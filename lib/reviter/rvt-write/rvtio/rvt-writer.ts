/**
 * The parameter-editing entry of RvtIO's writer: checks the source against the
 * write-capability matrix, plans an ordered batch of edits, rebuilds the edited
 * partition and metadata streams, patches the compound file and checks the
 * output again. Ports the `SetParameters` / `SetFamilyParameters` path of
 * `src/RvtIO/Writing/RvtWriter.cs` and the owner additions and removals of
 * `src/RvtIO/Writing/PartitionStreamEditor.cs` (in `../partition-stream.ts`)
 * (MIT, copyright (c) 2026 mahach666; see THIRD-PARTY-NOTICES.md).
 *
 * Differences: works on bytes, so the output is a patched copy of the source
 * compound file (every untouched stream and sector is kept, where RvtIO's
 * `ContainerRewriter` writes a new container); `BasicFileInfo` is read with
 * Reviter's parser; output-path checks (existing file, missing folder) are
 * left to the caller; without both paths the output is taken to be saved in
 * the source's folder. Not ported: `SaveAs`, `Rewrite` with paged-stream
 * edits, and `InspectCapabilities` as a public API.
 */

import { parseBasicFileInfoProperties } from "../../basic-file-info.ts";
import { patchCompoundFile, verifyPatchedCompoundFile } from "../cfb-patch.ts";
import { verifyPages } from "../page-codec.ts";
import { editPartition, PartitionFramingError, type PartitionOwnerAddition, type PartitionTags } from "../partition-stream.ts";
import { RvtWriteRefused, type RvtWriteRefusalCode } from "../source.ts";
import { builtInParameterId } from "./built-ins.ts";
import { dotnetTrim } from "./dotnet-number.ts";
import * as ExternalReferenceRelocation from "./external-reference-relocation.ts";
import { InvalidDataError, readPrefix } from "./paged-stream-codec.ts";
import * as ParameterWriter from "./parameter-writer.ts";
import { RvtRoot } from "./root.ts";
import * as StandaloneFamilyParameterWriter from "./standalone-family-parameter-writer.ts";
import { FormatsSchema, readTfSchema, SchemaRelease, type SchemaDocument } from "./tf-schema.ts";

export const OLDEST_SUPPORTED_RELEASE = 2020;
export const NEWEST_SUPPORTED_RELEASE = 2027;

export type ParameterEdit = { elementId: bigint; parameterId: bigint; value: string | null };
export type FamilyParameterEdit = { familyTypeName: string; parameterId: bigint; value: string | null };
export type WriteOptions = {
  /** The source file's path, for the file kind and for relocating relative external references. */
  sourcePath?: string;
  /** The output file's path; with `sourcePath`, a different folder checks the relative external references. */
  outputPath?: string;
  /** Whether two full paths name the same file (RvtIO's `FileIdentity.SameFile`); defaults to comparing the paths. */
  sameFile?: ExternalReferenceRelocation.SameFile;
};
export type WriteResult = {
  bytes: Uint8Array;
  /** The replaced streams, as stored in the compound file. */
  changedStreams: string[];
  /** Edited records, plus three for each added or removed project owner. */
  rewrittenRecordCount: number;
  fileKind: FileKind;
  effectiveRelease: number;
};

export const FileKind = { Unknown: "unknown", Project: "project", Family: "family" } as const;
export type FileKind = (typeof FileKind)[keyof typeof FileKind];

type Support = { supported: true } | { supported: false; code: RvtWriteRefusalCode; reason: string };
const SUPPORTED: Support = { supported: true };
const refused = (code: RvtWriteRefusalCode, reason: string): Support => ({ supported: false, code, reason });

type Capabilities = {
  fileKind: FileKind;
  savedRelease: number | null;
  schemaRelease: number | null;
  effectiveRelease: number | null;
  elementIdWidth: 4 | 8 | null;
  partitionStreamCount: number;
  saveAs: Support;
  pagedStreamRewrite: Support;
  partitionRecordRewrite: Support;
};

type Inspection = {
  capabilities: Capabilities;
  framingTags: PartitionTags | null;
  relocation: ExternalReferenceRelocation.RelocationInspection;
};

/** `long.TryParse` of the CLI: a parameter id is a non-zero integer or a `BuiltInParameter` name (case-sensitive). */
export function parseParameterId(text: string): bigint {
  if (/^[+-]?[0-9]+$/.test(text)) {
    const id = BigInt(text);
    if (id >= -0x8000000000000000n && id <= 0x7fffffffffffffffn) {
      if (id === 0n) throw new RvtWriteRefused("unsupported-parameter", "The parameter ID cannot be zero.");
      return id;
    }
  }
  const builtIn = builtInParameterId(text);
  if (builtIn !== undefined) return BigInt(builtIn);
  throw new RvtWriteRefused("unsupported-parameter", `'${text}' is neither a parameter ID nor a BuiltInParameter name.`);
}

/** RvtIO's `RvtWriter.SetParameters`: an ordered batch of project parameter edits; `value` null clears. */
export function setParameters(file: Uint8Array, edits: readonly ParameterEdit[], options: WriteOptions = {}): WriteResult {
  if (!hasExtension(options.sourcePath, ".rvt") || !hasExtension(options.outputPath, ".rvt")) {
    throw new RvtWriteRefused("unsupported-parameter-file", "Parameter edits require a source and output with the .rvt extension.");
  }
  if (edits.length === 0) throw new RangeError("At least one parameter edit is required.");
  const batch = edits.map((edit) => {
    ParameterWriter.validate(edit.parameterId, edit.value);
    if (edit.elementId <= 0n) throw new RangeError(`The element ID ${edit.elementId} must be positive.`);
    return new ParameterWriter.Edit(edit.elementId, edit.parameterId, edit.value);
  });
  return rewriteCore(file, options, batch, null);
}

/** RvtIO's `RvtWriter.SetFamilyParameters`: an ordered batch of edits of a family document's types. */
export function setFamilyParameters(file: Uint8Array, edits: readonly FamilyParameterEdit[], options: WriteOptions = {}): WriteResult {
  if (!hasExtension(options.sourcePath, ".rfa") || !hasExtension(options.outputPath, ".rfa")) {
    throw new RvtWriteRefused("unsupported-parameter-file", "Family parameter edits require a source and output with the .rfa extension.");
  }
  if (edits.length === 0) throw new RangeError("At least one parameter edit is required.");
  const batch = edits.map((edit) => {
    if (dotnetTrim(edit.familyTypeName) === "") throw new RangeError("The family type name cannot be empty.");
    if (edit.parameterId === 0n) throw new RangeError("The parameter ID cannot be zero.");
    StandaloneFamilyParameterWriter.validate(edit.parameterId, edit.value);
    return new StandaloneFamilyParameterWriter.Edit(edit.familyTypeName, edit.parameterId, edit.value);
  });
  return rewriteCore(file, options, null, batch);
}

/** A path without one is taken to have the expected extension (the caller works on bytes). */
function hasExtension(path: string | undefined, extension: string): boolean {
  return path === undefined || extensionOf(path).toLowerCase() === extension;
}

/** `Path.GetExtension`. */
function extensionOf(path: string): string {
  const name = path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
  const dot = name.lastIndexOf(".");
  return dot < 0 || dot === name.length - 1 ? "" : name.slice(dot);
}

function rewriteCore(
  file: Uint8Array,
  options: WriteOptions,
  parameterEdits: ParameterWriter.Edit[] | null,
  familyEdits: StandaloneFamilyParameterWriter.Edit[] | null,
): WriteResult {
  const root = rootOf(file);
  const fullSource = options.sourcePath !== undefined ? ExternalReferenceRelocation.getFullPath(absolute(options.sourcePath)) : null;
  const fullOutput = options.outputPath !== undefined ? ExternalReferenceRelocation.getFullPath(absolute(options.outputPath)) : null;
  const sameFile = options.sameFile ?? ExternalReferenceRelocation.samePath;
  const differentFolder = fullSource !== null && fullOutput !== null &&
    !ExternalReferenceRelocation.sameDirectory(ExternalReferenceRelocation.directoryName(fullSource),
      ExternalReferenceRelocation.directoryName(fullOutput), sameFile);
  const inspection = inspectSource(root, options.sourcePath ?? null, differentFolder);
  const capabilities = inspection.capabilities;

  requireSupported(capabilities.saveAs);
  requireSupported(capabilities.partitionRecordRewrite);
  const requiredKind = familyEdits === null ? FileKind.Project : FileKind.Family;
  if (capabilities.fileKind !== requiredKind) {
    throw new RvtWriteRefused("unsupported-parameter-file", `This edit requires a local Revit ${requiredKind}.`);
  }

  if (fullSource !== null && fullOutput !== null) {
    ExternalReferenceRelocation.validateExternalReferenceRelocation(inspection.relocation, fullSource, fullOutput, sameFile);
  }

  const pending = new ParameterWriter.Pending();
  const tags = inspection.framingTags!;
  const idWidth = capabilities.elementIdWidth!;
  for (const edit of parameterEdits ?? []) pending.apply(ParameterWriter.plan(root, tags, idWidth, edit, pending));
  for (const edit of familyEdits ?? []) pending.apply(StandaloneFamilyParameterWriter.plan(root, tags, idWidth, edit, pending));
  const recordEdits = [...pending.records.values()];

  const replacements = new Map<string, Uint8Array>();
  if (recordEdits.length > 0) buildReplacements(root, inspection, recordEdits, pending, replacements);
  const rewrittenRecordCount = recordEdits.length + 3 * (pending.addedProjectOwners.length + pending.removedProjectOwners.size);
  for (const [path, bytes] of pending.metadata) {
    const canonical = root.canonicalPath(path);
    if (canonical === null) throw new Error(`The given key '${path}' was not present in the dictionary.`);
    if (replacements.has(canonical)) throw new Error(`An item with the same key has already been added. Key: ${canonical}`);
    replacements.set(canonical, bytes);
  }

  const bytes = replacements.size === 0 ? file.slice() : patchCompoundFile(file, replacements);
  if (replacements.size !== 0) {
    verifyPatchedCompoundFile(file, bytes, replacements);
    verifyOutputEligibility(bytes, fullOutput !== null && kindFromPath(fullOutput) !== FileKind.Unknown ? fullOutput : options.sourcePath ?? null,
      capabilities, recordEdits.length, new Set(replacements.keys()));
  }
  return {
    bytes,
    changedStreams: [...replacements.keys()],
    rewrittenRecordCount,
    fileKind: capabilities.fileKind,
    effectiveRelease: capabilities.effectiveRelease!,
  };
}

const roots = new WeakMap<Uint8Array, RvtRoot>();

/** One view (with its decoded partitions) per source buffer, so a caller editing the same bytes repeatedly decodes them once. */
function rootOf(file: Uint8Array): RvtRoot {
  let root = roots.get(file);
  if (!root) roots.set(file, (root = new RvtRoot(file)));
  return root;
}

function absolute(path: string): string {
  if (path.startsWith("/")) return path;
  const cwd = typeof process !== "undefined" && typeof process.cwd === "function" ? process.cwd() : "/";
  return `${cwd}/${path}`;
}

function requireSupported(support: Support): void {
  if (!support.supported) throw new RvtWriteRefused(support.code, support.reason);
}

function verifyOutputEligibility(output: Uint8Array, pathHint: string | null, source: Capabilities, partitionEdits: number,
  replaced: ReadonlySet<string>): void {
  // The streams the patch kept are the source's bytes, which the source inspection already checked; the replaced partitions
  // passed the same page-parity and framing checks when `editPartition` walked its output, and `verifyPatchedCompoundFile`
  // showed the written streams hold exactly those bytes. The other replaced streams (ProjectInformation) are not checked here.
  const written = inspectRoot(new RvtRoot(output), pathHint, false,
    (path) => !replaced.has(path) || partitionNumber(path) !== null).capabilities;
  requireSupported(written.saveAs);
  if (source.pagedStreamRewrite.supported) requireSupported(written.pagedStreamRewrite);
  if (partitionEdits > 0 || source.partitionRecordRewrite.supported) requireSupported(written.partitionRecordRewrite);
}

function buildReplacements(
  root: RvtRoot,
  inspection: Inspection,
  recordEdits: readonly ParameterWriter.RvtPartitionRecordEdit[],
  pending: ParameterWriter.Pending,
  replacements: Map<string, Uint8Array>,
): void {
  for (const edit of recordEdits) {
    if (edit.partitionNumber < 0) throw new RvtWriteRefused("invalid-record-target", `Partition number ${edit.partitionNumber} cannot be negative.`);
  }
  const additions = new Map<number, PartitionOwnerAddition[]>();
  for (const addition of pending.addedProjectOwners) {
    const list = additions.get(addition.partition) ?? [];
    list.push({ owner: addition.owner, bodies: addition.bodies });
    additions.set(addition.partition, list);
  }
  const removals = new Map<number, Set<bigint>>();
  for (const key of pending.removedProjectOwners) {
    const [partition, owner] = key.split(":");
    const set = removals.get(Number(partition)) ?? new Set<bigint>();
    set.add(BigInt(owner!));
    removals.set(Number(partition), set);
  }
  const recordGroups = new Map<number, ParameterWriter.RvtPartitionRecordEdit[]>();
  for (const edit of recordEdits) {
    const list = recordGroups.get(edit.partitionNumber) ?? [];
    list.push(edit);
    recordGroups.set(edit.partitionNumber, list);
  }
  if ([...additions.keys()].some((partition) => !recordGroups.has(partition))) {
    throw ParameterWriter.unverified("An added project owner has no corresponding edit in its partition.");
  }
  for (const partition of new Set([...recordGroups.keys(), ...removals.keys()])) {
    const partKey = `Partitions/${partition}`;
    const canonical = root.canonicalPath(partKey);
    if (canonical === null) throw new RvtWriteRefused("missing-partition", `Partition stream '${partKey}' does not exist in the source container.`);
    if (replacements.has(canonical)) throw new RvtWriteRefused("duplicate-edit", `Stream '${canonical}' is targeted more than once.`);
    const original = root.tryOpenStream(canonical)!;
    const edits = (recordGroups.get(partition) ?? []).map((e) => ({ block: e.block, channel: e.channel, owner: e.ownerId, body: e.body }));
    try {
      replacements.set(canonical, editPartition(original, inspection.framingTags!, inspection.capabilities.elementIdWidth!, edits, {
        additions: additions.get(partition) ?? [],
        removals: removals.get(partition) ?? new Set(),
      }));
    } catch (error) {
      if (!(error instanceof PartitionFramingError)) throw error;
      const message = `In '${canonical}': ${error.message}`;
      if (additions.has(partition) || removals.has(partition)) throw new RvtWriteRefused("unverified-parameter-storage", message);
      if (error.message.includes("edited twice")) throw new RvtWriteRefused("duplicate-edit", message);
      if (error.message.includes("occurs 0 times")) throw new RvtWriteRefused("missing-record", message);
      if (error.message.includes("occurs") || error.message.startsWith("Invalid record target")) {
        throw new RvtWriteRefused("invalid-record-target", message);
      }
      throw error;
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Inspection

const inspections = new WeakMap<RvtRoot, Map<string, Inspection>>();

/** The source inspection, kept per source buffer: its bytes do not change between batches. */
function inspectSource(root: RvtRoot, sourcePath: string | null, inspectImageLinks: boolean): Inspection {
  let cache = inspections.get(root);
  if (!cache) inspections.set(root, (cache = new Map()));
  const key = `${inspectImageLinks}\0${sourcePath ?? ""}`;
  let inspection = cache.get(key);
  if (!inspection) cache.set(key, (inspection = inspectRoot(root, sourcePath, inspectImageLinks)));
  return inspection;
}

function inspectRoot(root: RvtRoot, sourcePath: string | null, inspectImageLinks: boolean,
  checked: (path: string) => boolean = () => false): Inspection {
  const bfiBytes = root.tryOpenStream("BasicFileInfo");
  const hasBasicFileInfo = bfiBytes !== null;
  const bfi = bfiBytes !== null ? parseBasicFileInfoProperties(bfiBytes) : null;
  const properties = bfi?.properties ?? {};
  const format = properties.Format !== undefined && /^[0-9]{4}$/.test(properties.Format) ? properties.Format
    : bfi?.format !== undefined ? String(bfi.format) : undefined;
  const savedRelease = SchemaRelease.saved(format);
  const isWorkshared = parseWorksharingState(properties.Worksharing);
  const isCloudModel = parseCloudModelState(properties.IsSingleUserCloudModel, properties["Central Model Path"]);

  const streamPaths = root.streamPaths();
  const fileKind = detectFileKind(root, bfi?.lastSavePath ?? properties.LastSavePath ?? null, sourcePath);
  const partitionNumbers = streamPaths.map(partitionNumber).filter((n): n is number => n !== null).sort((a, b) => a - b);

  let parityFailure: Support | null = null;
  let globalDecodeFailure: Support | null = null;
  for (const path of streamPaths) {
    const upper = path.toUpperCase();
    const isGlobal = upper.startsWith("GLOBAL/");
    if (!upper.startsWith("FORMATS/") && !isGlobal && partitionNumber(path) === null) continue;
    if (checked(path)) continue;
    const raw = root.tryOpenStream(path)!;
    const check = verifyPages(raw);
    if (check.status === "bad-page" || check.status === "bad-tail") {
      parityFailure ??= refused("corrupt-page-parity",
        `Stream '${path}' fails page parity at page ${check.page} (${check.status === "bad-page" ? "BadPage" : "BadTail"}).`);
      continue;
    }
    if (isGlobal && globalDecodeFailure === null) {
      try {
        readPrefix(raw);
      } catch (error) {
        if (!(error instanceof InvalidDataError)) throw error;
        globalDecodeFailure = refused("unreadable-paged-stream", `Paged stream '${path}' cannot be decoded cleanly: ${error.message}`);
      }
    }
  }

  const schemaDoc = readTfSchema(root);
  const formats = schemaDoc === null ? null : new FormatsSchema(schemaDoc);
  const schemaRelease = formats === null ? null : SchemaRelease.fromSchema(formats);
  const effectiveRelease = SchemaRelease.effective(savedRelease, schemaRelease);
  const idWidth = SchemaRelease.idWidth(effectiveRelease);
  const framingTags = formats === null ? null : ParameterWriter.tagsOf(formats);
  const rvtLinkClassTag = findClassTag(schemaDoc, "RvtLinkSymbol");
  const pointCloudClassTag = findClassTag(schemaDoc, "PointCloudType");
  const imageLinks: ExternalReferenceRelocation.ImageLink[] = [];
  let inspectImage: ((owner: bigint, body: Uint8Array) => void) | null = null;
  const imageTag = inspectImageLinks && schemaDoc !== null ? findClassTag(schemaDoc, "ImageSymbol") : null;
  if (imageTag !== null) {
    const walker = ExternalReferenceRelocation.imageLinkWalker(schemaDoc!);
    inspectImage = (owner, body) => {
      const link = ExternalReferenceRelocation.inspectImageLink(walker, imageTag, owner, body);
      if (link !== null) imageLinks.push(link);
    };
  }

  const baseFailure = evaluateBaseEligibility(fileKind, hasBasicFileInfo, isCloudModel, isWorkshared, parityFailure, schemaDoc,
    savedRelease, schemaRelease);
  let saveAs: Support;
  let pagedStreamRewrite: Support;
  let partitionRecordRewrite: Support;
  const partitionRevitLinkIds = new Set<bigint>();
  let hasPartitionPointClouds = false;
  if (baseFailure !== null) {
    saveAs = pagedStreamRewrite = partitionRecordRewrite = baseFailure;
  } else {
    saveAs = SUPPORTED;
    pagedStreamRewrite = globalDecodeFailure ?? SUPPORTED;
    const result = evaluatePartitionEligibility(root, partitionNumbers, framingTags, idWidth, rvtLinkClassTag, pointCloudClassTag, inspectImage,
      partitionRevitLinkIds, checked);
    partitionRecordRewrite = result.support;
    hasPartitionPointClouds = result.hasPointClouds;
  }

  const transmissionPath = root.canonicalPath("TransmissionData");
  return {
    capabilities: {
      fileKind, savedRelease, schemaRelease, effectiveRelease, elementIdWidth: idWidth, partitionStreamCount: partitionNumbers.length,
      saveAs, pagedStreamRewrite, partitionRecordRewrite,
    },
    framingTags,
    relocation: {
      hasPartitionPointClouds,
      imageLinks,
      partitionRevitLinkIds,
      transmissionData: transmissionPath === null ? null : root.tryOpenStream(transmissionPath),
    },
  };
}

function findClassTag(schemaDoc: SchemaDocument | null, className: string): number | null {
  if (schemaDoc === null) return null;
  for (const cls of schemaDoc.classes) if (cls.name === className && cls.id >= 0 && cls.id <= 0xffff) return cls.id;
  return null;
}

const equalsIgnoreCase = (a: string, b: string) => a.toUpperCase() === b.toUpperCase();

function parseWorksharingState(value: string | undefined): boolean | null {
  if (value === undefined || dotnetTrim(value) === "") return null;
  const trimmed = dotnetTrim(value);
  if (equalsIgnoreCase(trimmed, "Not enabled")) return false;
  if (equalsIgnoreCase(trimmed, "Local") || equalsIgnoreCase(trimmed, "Central") || equalsIgnoreCase(trimmed, "Enabled")) return true;
  return null;
}

function parseCloudModelState(singleUserCloudValue: string | undefined, centralPath: string | undefined): boolean | null {
  if (isCloudCentralPath(centralPath)) return true;
  if (singleUserCloudValue === undefined || dotnetTrim(singleUserCloudValue) === "") return null;
  const trimmed = dotnetTrim(singleUserCloudValue);
  if (equalsIgnoreCase(trimmed, "True")) return true;
  if (equalsIgnoreCase(trimmed, "False")) return false;
  return null;
}

function isCloudCentralPath(centralPath: string | undefined): boolean {
  if (centralPath === undefined || dotnetTrim(centralPath) === "") return false;
  const upper = centralPath.toUpperCase();
  return upper.startsWith("AUTODESK DOCS://") || upper.startsWith("BIM 360://") || upper.startsWith("CLD://");
}

function evaluateBaseEligibility(
  fileKind: FileKind, hasBasicFileInfo: boolean, isCloudModel: boolean | null, isWorkshared: boolean | null, parityFailure: Support | null,
  schemaDoc: SchemaDocument | null, savedRelease: number | null, schemaRelease: number | null,
): Support | null {
  if (fileKind === FileKind.Unknown) {
    return refused("unknown-file-kind", "The file kind (.rvt project or .rfa family) could not be determined from container streams or file extension.");
  }
  if (isCloudModel === true) return refused("cloud-model", "Cloud-hosted Revit models are outside the supported local-file write scope.");
  if (isWorkshared === true) return refused("workshared-model", "Workshared Revit models are outside the supported non-workshared local-file write scope.");
  if (!hasBasicFileInfo) {
    return refused("missing-metadata", "BasicFileInfo is missing from the container, so sharing, hosting, and saving-release state cannot be established.");
  }
  if (isWorkshared === null) {
    return refused("missing-metadata", "BasicFileInfo lacks a recognised Worksharing field, so non-workshared state cannot be established.");
  }
  if (isCloudModel === null) {
    return refused("missing-metadata", "BasicFileInfo lacks a recognised IsSingleUserCloudModel field, so local non-cloud hosting cannot be established.");
  }
  if (savedRelease === null) {
    return refused("missing-metadata", "BasicFileInfo lacks a recognised saving release, so compatibility with Formats/Latest cannot be established.");
  }
  if (parityFailure !== null) return parityFailure;
  if (schemaDoc === null) return refused("missing-schema", "The embedded class schema (Formats/Latest) is missing or unreadable.");
  if (schemaRelease === null) return refused("unrecognised-release", "The Revit release of Formats/Latest is not recognised.");
  if (savedRelease !== schemaRelease) {
    return refused("release-mismatch", `The file was saved by Revit ${savedRelease} while Formats/Latest carries the schema of Revit ${schemaRelease}.`);
  }
  if (schemaRelease < OLDEST_SUPPORTED_RELEASE || schemaRelease > NEWEST_SUPPORTED_RELEASE) {
    return refused("unsupported-release",
      `Revit release ${schemaRelease} is outside the supported write range (${OLDEST_SUPPORTED_RELEASE}-${NEWEST_SUPPORTED_RELEASE}).`);
  }
  return null;
}

function evaluatePartitionEligibility(
  root: RvtRoot, partitionNumbers: number[], framingTags: PartitionTags | null, idWidth: 4 | 8 | null, rvtLinkClassTag: number | null,
  pointCloudClassTag: number | null, inspectImage: ((owner: bigint, body: Uint8Array) => void) | null, revitLinkIds: Set<bigint>,
  checked: (path: string) => boolean,
): { support: Support; hasPointClouds: boolean } {
  let hasPointClouds = false;
  if (framingTags === null) {
    return { support: refused("missing-framing-markers", "Formats/Latest lacks the partition framing marker classes."), hasPointClouds };
  }
  if (idWidth !== 4 && idWidth !== 8) return { support: refused("unknown-id-width", "The element identifier byte width is unknown."), hasPointClouds };
  if (partitionNumbers.length === 0) {
    return { support: refused("missing-partitions", "The file contains no numbered partition streams under Partitions/."), hasPointClouds };
  }
  for (const number of partitionNumbers) {
    const path = root.canonicalPath(`Partitions/${number}`)!;
    if (checked(path)) continue;
    let records;
    try {
      records = ParameterWriter.decodePartition(root, framingTags, idWidth, number);
    } catch (error) {
      if (!(error instanceof PartitionFramingError)) throw error;
      // The framing walk checks each record's Adler-32 as it goes; RvtIO reports a mismatch separately.
      const checksum = /record-checksum \(block \d+, channel (\d+), owner (\d+)\)/.exec(error.message);
      return {
        support: checksum
          ? refused("partition-checksum-failed",
            `Partition stream '${path}' has a mismatched Adler-32 checksum on channel ${checksum[1]}, owner ${checksum[2]}.`)
          : refused("partition-framing-failed", `Partition stream '${path}' fails framing verification (${error.message}).`),
        hasPointClouds,
      };
    }
    for (const record of records) {
      if (record.block !== 0 || record.channel !== 102 || record.body.length < 2) continue;
      const classTag = record.body[0]! | (record.body[1]! << 8);
      if (rvtLinkClassTag === classTag) revitLinkIds.add(record.owner);
      if (pointCloudClassTag === classTag) hasPointClouds = true;
      inspectImage?.(record.owner, record.body);
    }
  }
  return { support: SUPPORTED, hasPointClouds };
}

function detectFileKind(root: RvtRoot, lastSavePath: string | null, sourcePath: string | null): FileKind {
  if (root.canonicalPath("PartAtom") !== null) return FileKind.Family;
  if (root.canonicalPath("ProjectInformation") !== null) return FileKind.Project;
  const fromMeta = kindFromPath(lastSavePath);
  return fromMeta !== FileKind.Unknown ? fromMeta : kindFromPath(sourcePath);
}

function kindFromPath(path: string | null): FileKind {
  if (path === null || dotnetTrim(path) === "") return FileKind.Unknown;
  const ext = extensionOf(path).toLowerCase();
  if (ext === ".rfa" || ext === ".rft") return FileKind.Family;
  if (ext === ".rvt" || ext === ".rte") return FileKind.Project;
  return FileKind.Unknown;
}

function partitionNumber(path: string): number | null {
  const match = /^Partitions\/([0-9]+)$/i.exec(path);
  if (!match) return null;
  const value = Number(match[1]);
  return value <= 0x7fffffff ? value : null;
}
