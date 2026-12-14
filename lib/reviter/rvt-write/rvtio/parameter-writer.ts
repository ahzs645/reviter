/**
 * The parameter edit planner: one edit of an element's parameter, checked and
 * turned into replaced partition records (and, for Project Information, the
 * `ProjectInformation` stream). Ports `src/RvtIO/Writing/ParameterWriter.cs`
 * (MIT, copyright (c) 2026 mahach666; see THIRD-PARTY-NOTICES.md), dispatching
 * to the other writers of this folder as RvtIO does.
 *
 * Differences: the `ProjectInformation` archive is deflated by fflate (its XML
 * matches RvtIO's byte for byte); the decoded partition records of a file are
 * kept between scans.
 */

import { readPartition, PartitionFramingError, type PartitionRecord, type PartitionTags } from "../partition-stream.ts";
import { readSingleEntryZip, writeSingleEntryZip } from "../project-info.ts";
import { RvtWriteRefused } from "../source.ts";
import { BuiltInCategory, BuiltInParameter, builtInParameterName, StorageType, UnitType } from "./built-ins.ts";
import * as DatumNameWriter from "./datum-name-writer.ts";
import * as ElemTableLayout from "./elem-table-layout.ts";
import { FormulaParameterStorage } from "./formula-parameter-storage.ts";
import * as GlobalParameterWriter from "./global-parameter-writer.ts";
import * as ImportedImageReference from "./imported-image-reference.ts";
import * as LevelElevationWriter from "./level-elevation-writer.ts";
import * as LinkedImageReference from "./linked-image-reference.ts";
import * as LoadedFamilyParameterWriter from "./loaded-family-parameter-writer.ts";
import { readPagedGzipStream } from "./paged-gzip-stream.ts";
import * as ParameterFormulaEvaluator from "./parameter-formula-evaluator.ts";
import * as ParameterMeasurement from "./parameter-measurement.ts";
import { ProjectFamilyReference } from "./project-family-reference.ts";
import type { RvtRoot } from "./root.ts";
import { FormatsSchema, readTfSchema, SchemaRelease, type SchemaDocument, type SchemaField } from "./tf-schema.ts";
import * as UserParameterWriter from "./user-parameter-writer.ts";
import * as WallHeightWriter from "./wall-height-writer.ts";
import { elementsOf, loadXDocument, saveXDocument, XmlError } from "./xml-linq.ts";
import { bodyTag, CaptureKind, WideBlockWalker, type Capture, type Walk } from "./wide-block-walker.ts";

/** One parameter edit; `value` null clears the value. */
export class Edit {
  readonly elementId: bigint;
  readonly parameterId: bigint;
  readonly value: string | null;
  constructor(elementId: bigint, parameterId: bigint, value: string | null) {
    this.elementId = elementId;
    this.parameterId = parameterId;
    this.value = value;
  }
  get parameter(): number {
    return Number(this.parameterId);
  }
  get userDefined(): boolean {
    return this.parameterId > 0n;
  }
}

/** RvtIO's `RvtPartitionRecordEdit`. */
export type RvtPartitionRecordEdit = { partitionNumber: number; channel: number; ownerId: bigint; body: Uint8Array; block: number };

export function recordEdit(partitionNumber: number, channel: number, ownerId: bigint, body: Uint8Array, block = 0): RvtPartitionRecordEdit {
  return { partitionNumber, channel, ownerId, body, block };
}

export type PlanResult = { records: RvtPartitionRecordEdit[]; metadata: { path: string; bytes: Uint8Array } | null };

export function planResult(records: RvtPartitionRecordEdit[], metadata: { path: string; bytes: Uint8Array } | null = null): PlanResult {
  return { records, metadata };
}

/** RvtIO's `PartitionOwnerAddition`: a new project element with its three records (channels 101, 102, 103). */
export type PartitionOwnerAddition = { partition: number; owner: bigint; bodies: Uint8Array[] };

const recordKey = (partition: number, block: number, channel: number, owner: bigint) => `${partition}:${block}:${channel}:${owner}`;
const ownerKey = (partition: number, owner: bigint) => `${partition}:${owner}`;

/** The edits of a batch so far: later edits read the records and streams earlier ones produced. */
export class Pending {
  readonly records = new Map<string, RvtPartitionRecordEdit>();
  readonly metadata = new Map<string, Uint8Array>();
  readonly addedProjectOwners: PartitionOwnerAddition[] = [];
  /** `partition:owner` keys of removed project owners. */
  readonly removedProjectOwners = new Set<string>();
  globalParameterDependencies: unknown = null;

  apply(plan: PlanResult | null): void {
    if (plan === null) return;
    for (const edit of plan.records) this.records.set(recordKey(edit.partitionNumber, edit.block, edit.channel, edit.ownerId), edit);
    if (plan.metadata) this.setMetadata(plan.metadata.path, plan.metadata.bytes);
  }

  setMetadata(path: string, bytes: Uint8Array): void {
    for (const key of this.metadata.keys()) if (key.toUpperCase() === path.toUpperCase()) this.metadata.delete(key);
    this.metadata.set(path, bytes);
  }

  getMetadata(path: string): Uint8Array | undefined {
    for (const [key, bytes] of this.metadata) if (key.toUpperCase() === path.toUpperCase()) return bytes;
    return undefined;
  }

  isRemoved(partition: number, owner: bigint): boolean {
    return this.removedProjectOwners.has(ownerKey(partition, owner));
  }

  removeOwner(partition: number, owner: bigint): void {
    this.removedProjectOwners.add(ownerKey(partition, owner));
  }

  /** The bytes of a metadata stream as edited so far, else as stored; null when missing. */
  openMetadata(root: RvtRoot, path: string): Uint8Array | null {
    return this.getMetadata(path) ?? root.tryOpenStream(path);
  }

  /** The edited record, if any. */
  record(partition: number, block: number, channel: number, owner: bigint): RvtPartitionRecordEdit | undefined {
    return this.records.get(recordKey(partition, block, channel, owner));
  }
}

const FIELDS = new Map<number, string>([
  [BuiltInParameter.CLIENT_NAME, "Client_Name"],
  [BuiltInParameter.PROJECT_ADDRESS, "Project_Address"],
  [BuiltInParameter.PROJECT_ISSUE_DATE, "Project_Issue_Date"],
  [BuiltInParameter.PROJECT_NAME, "Project_Name"],
  [BuiltInParameter.PROJECT_NUMBER, "Project_Number"],
  [BuiltInParameter.PROJECT_STATUS, "Project_Status"],
]);

export function isTypeIdentity(parameter: number): boolean {
  return (
    parameter === BuiltInParameter.ALL_MODEL_TYPE_MARK || parameter === BuiltInParameter.ALL_MODEL_TYPE_COMMENTS ||
    parameter === BuiltInParameter.ALL_MODEL_DESCRIPTION || parameter === BuiltInParameter.ALL_MODEL_MANUFACTURER ||
    parameter === BuiltInParameter.ALL_MODEL_MODEL || parameter === BuiltInParameter.ALL_MODEL_URL ||
    parameter === BuiltInParameter.FIRE_RATING || parameter === BuiltInParameter.ALL_MODEL_COST
  );
}

export function isImage(parameter: number): boolean {
  return parameter === BuiltInParameter.ALL_MODEL_IMAGE || parameter === BuiltInParameter.ALL_MODEL_TYPE_IMAGE;
}

export function isSupportedBuiltInGlobalProperty(id: bigint): boolean {
  const n = Number(id);
  return (
    n === BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS || n === BuiltInParameter.ALL_MODEL_TYPE_COMMENTS ||
    n === BuiltInParameter.ALL_MODEL_DESCRIPTION || n === BuiltInParameter.ALL_MODEL_MANUFACTURER ||
    n === BuiltInParameter.ALL_MODEL_MODEL || n === BuiltInParameter.ALL_MODEL_COST || n === BuiltInParameter.FIRE_RATING
  );
}

export function validate(parameterId: bigint, value: string | null): void {
  if (parameterId < -0x80000000n) throw new RvtWriteRefused("unsupported-parameter", `Writing parameter ${parameterId} has not been verified.`);
  const parameter = Number(parameterId);
  if (parameter === BuiltInParameter.HOST_AREA_COMPUTED) {
    throw new RvtWriteRefused("read-only-parameter", "Revit computes HOST_AREA_COMPUTED and exposes it as read-only.");
  }
  if (
    parameterId <= 0n &&
    !(parameter === BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS || parameter === BuiltInParameter.ALL_MODEL_MARK ||
      parameter === BuiltInParameter.DATUM_TEXT || parameter === BuiltInParameter.LEVEL_ELEV) &&
    !WallHeightWriter.isWallOrOpeningParameter(parameter) && !isTypeIdentity(parameter) && !isImage(parameter) && !FIELDS.has(parameter)
  ) {
    throw new RvtWriteRefused("unsupported-parameter", `Writing ${builtInParameterName(parameter)} has not been verified.`);
  }
  if (value === null) {
    if (parameterId <= 0n) throw new RvtWriteRefused("unsupported-parameter-clear", "Revit ClearValue requires a shared parameter with HideWhenNoValue.");
    return;
  }
  validateText(value);
}

/** `XmlConvert.VerifyXmlChars`: tab, line feed, carriage return, U+0020 to U+D7FF, U+E000 to U+FFFD and paired surrogates. */
export function validateText(value: string): void {
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i);
    if (c === 0x9 || c === 0xa || c === 0xd || (c >= 0x20 && c <= 0xd7ff) || (c >= 0xe000 && c <= 0xfffd)) continue;
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        continue;
      }
    }
    throw new RvtWriteRefused("invalid-parameter-value", "The text contains a character that the supported parameter values cannot represent.");
  }
}

export function unverified(message: string): RvtWriteRefused {
  return new RvtWriteRefused("unverified-parameter-storage", message);
}

/** The partition framing tags of a schema, or null (RvtIO's `PartitionFraming.TagsOf`). */
export function tagsOf(formats: FormatsSchema): PartitionTags | null {
  const id = (name: string) => {
    const value = formats.idOf(name);
    return value !== null && value <= 0xffff ? value : null;
  };
  const contentMarker = id("ContentMarker");
  const contentKey = id("ContentKey");
  const segmentMarker = id("SegmentMarker");
  const segmentCheckback = id("SegmentCheckback");
  const signatureMarker = id("SignatureMarker");
  return contentMarker !== null && contentKey !== null && segmentMarker !== null && segmentCheckback !== null && signatureMarker !== null
    ? { contentMarker, contentKey, segmentMarker, segmentCheckback, signatureMarker }
    : null;
}

/** A record as `scanPartitions` hands it over (RvtIO's `PartitionFraming.Record`). */
export type ScannedRecord = PartitionRecord;

/** The record an earlier edit of the batch produced, if any. */
export function pendingRecord(pending: Pending, partition: number, block: number, channel: number, owner: bigint): RvtPartitionRecordEdit | undefined {
  return pending.record(partition, block, channel, owner);
}

const decodedPartitions = new WeakMap<RvtRoot, Map<number, PartitionRecord[]>>();

/** The records of `Partitions/<number>` as stored, decoded once per file; throws `PartitionFramingError`. */
export function decodePartition(root: RvtRoot, tags: PartitionTags, idWidth: number, number: number): PartitionRecord[] {
  let cache = decodedPartitions.get(root);
  if (!cache) decodedPartitions.set(root, (cache = new Map()));
  let records = cache.get(number);
  if (!records) {
    const stored = root.tryOpenStream(`Partitions/${number}`);
    if (!stored) throw new PartitionFramingError(`Partition ${number} is missing.`);
    records = readPartition(stored, tags, idWidth as 4 | 8);
    cache.set(number, records);
  }
  return records;
}

/** Every record of every partition (`Partitions/<n>`), as edited by `pending` so far; removed project owners are left out. */
export function scanPartitions(
  root: RvtRoot,
  tags: PartitionTags,
  idWidth: number,
  visit: (partition: number, record: PartitionRecord) => void,
  pending: Pending,
): void {
  for (const number of root.partitionNumbers()) {
    let records: PartitionRecord[];
    try {
      records = decodePartition(root, tags, idWidth, number);
    } catch (error) {
      if (error instanceof PartitionFramingError) throw unverified(`Partition ${number} could not be read exactly (${error.message}).`);
      throw error;
    }
    for (const stored of records) {
      if (stored.block === 0 && pending.isRemoved(number, stored.owner)) continue;
      const edit = pending.record(number, stored.block, stored.channel, stored.owner);
      visit(number, edit ? { ...stored, body: edit.body } : stored);
    }
  }
}

export function encodeText(value: string): Uint8Array {
  const out = new Uint8Array(4 + 2 * value.length);
  new DataView(out.buffer).setInt32(0, value.length, true);
  for (let i = 0; i < value.length; i += 1) {
    const unit = value.charCodeAt(i);
    out[4 + 2 * i] = unit & 0xff;
    out[5 + 2 * i] = unit >>> 8;
  }
  return out;
}

export function encodeCost(value: string): Uint8Array {
  const cost = ParameterMeasurement.parse(UnitType.UT_Number, value);
  if (cost === null) throw new RvtWriteRefused("invalid-parameter-value", "Currency and Cost require a finite invariant number.");
  return encodeDouble(cost);
}

export function encodeDouble(value: number): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setFloat64(0, value, true);
  return out;
}

function valueSuffix(storage: StorageType): string {
  return storage === StorageType.String ? "AString" : storage === StorageType.Integer ? "Int" : storage === StorageType.ElementId ? "ElementId" : "Double";
}
const valueClass = (storage: StorageType) => `ParamValue${valueSuffix(storage)}`;
const storeClass = (storage: StorageType) => `ParamValueSet${valueSuffix(storage)}`;

/** RvtIO's `UserParameterWriter.Integer`: the integer (or pointer class) captured once under `key` in the root (-1) or a queued object. */
const integer = (walk: Walk, key: string, queueIndex = -1) => UserParameterWriter.integer(walk, key, queueIndex);

function storePointer(walk: Walk, storage: StorageType): Capture {
  const field = `m_p${storeClass(storage)}`;
  const matches = walk.exact
    ? walk.captures.filter((c) => c.atRoot && c.declaringClass === "Element" && c.field === field && c.kind === CaptureKind.PointerClass)
    : [];
  if (matches.length !== 1) throw unverified("The root parameter store could not be read exactly.");
  return matches[0]!;
}

function storeRow(walker: WideBlockWalker, tag: number, storage: StorageType): SchemaField[] {
  const store = walker.class(tag);
  const storeFields = store?.fields.filter((f) => f.stored) ?? [];
  const only = storeFields.length === 1 ? storeFields[0]! : null;
  if (!store || store.base !== 0 || store.name !== storeClass(storage) || !only || only.name !== "m_paramSet" || only.type !== 14 ||
    only.mods !== 0x50 || only.ref === null) {
    throw unverified("The parameter store layout could not be verified.");
  }
  const row = walker.class(only.ref);
  if (!row || row.base !== 0 || row.name !== valueClass(storage)) throw unverified("The parameter store layout could not be verified.");
  const fields = row.fields.filter((f) => f.stored);
  const names = fields.map((f) => f.name).join(",");
  if (names !== "m_paramId,m_value" && names !== "m_value,m_paramId") throw unverified("The parameter row layout could not be verified.");
  return fields;
}

export type FoundValue = { id: Capture; value: Capture };

export function findValue(walker: WideBlockWalker, walk: Walk, edit: Edit, storage: StorageType): FoundValue | null {
  const store = storePointer(walk, storage);
  const want = valueClass(storage);
  const matches: { capture: Capture; index: number }[] = [];
  walk.captures.forEach((capture, index) => {
    if (capture.declaringClass.startsWith("ParamValue") && capture.field === "m_paramId" && capture.integer === edit.parameterId) {
      matches.push({ capture, index });
    }
  });
  if (matches.length === 0) return null;
  const only = matches.length === 1 ? matches[0]! : null;
  if (!only || only.capture.queueIndex < 0 || only.capture.declaringClass !== want || only.capture.queueIndex !== storeSlot(walk, store)) {
    throw unverified(`No unique stored value was found for parameter ${edit.parameterId}.`);
  }
  const id = only.capture;
  const row = storeRow(walker, Number(store.integer), storage);
  const idFirst = row[0]!.name === "m_paramId";
  if (storage === StorageType.ElementId && (!idFirst || !isElementId(walker, row[1]!))) {
    throw unverified("The reference parameter's stored ID layout could not be verified.");
  }
  const valueIndex = only.index + (idFirst ? 1 : -1);
  const value = valueIndex >= 0 && valueIndex < walk.captures.length ? walk.captures[valueIndex]! : null;
  const kind = storage === StorageType.String ? CaptureKind.Text : storage === StorageType.Double ? CaptureKind.Real : CaptureKind.Integer;
  if (!value || value.field !== "m_value" || value.valueOffset < 0 || value.declaringClass !== want || value.queueIndex !== id.queueIndex ||
    value.kind !== kind) {
    throw unverified(`The stored value for parameter ${edit.parameterId} does not match its definition.`);
  }
  return { id, value };
}

function readU32(body: Uint8Array, at: number): number {
  return new DataView(body.buffer, body.byteOffset, body.byteLength).getUint32(at, true);
}

function writeU32(body: Uint8Array, at: number, value: number): void {
  new DataView(body.buffer, body.byteOffset, body.byteLength).setUint32(at, value >>> 0, true);
}

function removeValue(walk: Walk, body: Uint8Array, idWidth: number, storage: StorageType, row: FoundValue): Uint8Array {
  const valueLength =
    storage === StorageType.String ? 4 + 2 * row.value.text!.length : storage === StorageType.Integer ? 4 : storage === StorageType.Double ? 8 : idWidth;
  const slot = row.id.queueIndex;
  const countAt = walk.queueStart[slot]!;
  const storeEnd = slot + 1 === walk.queue.length ? body.length : walk.queueStart[slot + 1]!;
  const start = Math.min(row.id.valueOffset, row.value.valueOffset);
  const end = Math.max(row.id.valueOffset + idWidth, row.value.valueOffset + valueLength);
  const count = walk.captures.filter((c) => c.queueIndex === slot && c.declaringClass === valueClass(storage) && c.field === "m_paramId").length;
  if (start < countAt + 4 || end > storeEnd || end - start !== idWidth + valueLength || count === 0 || readU32(body, countAt) !== count) {
    throw unverified("The parameter row could not be located exactly for clearing.");
  }
  const updated = replaceValue(body, start, end - start, new Uint8Array(0));
  writeU32(updated, countAt, count - 1);
  return updated;
}

function insertValue(
  schema: FormatsSchema,
  walker: WideBlockWalker,
  walk: Walk,
  body: Uint8Array,
  idWidth: number,
  edit: Edit,
  storage: StorageType,
  replacement: Uint8Array,
): Uint8Array {
  const store = storePointer(walk, storage);
  const tag = schema.idOf(storeClass(storage));
  if (tag === null || (store.integer !== BigInt(tag) && store.integer !== 0n)) throw unverified("The parameter store class could not be verified.");
  const fields = storeRow(walker, tag, storage);
  const idFirst = fields[0]!.name === "m_paramId";
  const idField = fields[idFirst ? 0 : 1]!;
  const valueField = fields[idFirst ? 1 : 0]!;
  const badValue =
    storage === StorageType.String
      ? !idFirst || valueField.type !== 8 || (valueField.mods !== 0 && valueField.mods !== 0x60)
      : storage === StorageType.Integer
        ? !idFirst || valueField.type !== 4 || valueField.mods !== 0
        : storage === StorageType.ElementId
          ? !idFirst || !isElementId(walker, valueField)
          : valueField.type !== 7 || valueField.mods !== 0;
  if (!(isElementId(walker, idField) || (idField.type === 4 && idField.mods === 0 && idWidth === 4)) || badValue) {
    throw unverified("The parameter row encoding could not be verified.");
  }
  const row = new Uint8Array(idWidth + replacement.length);
  const rowView = new DataView(row.buffer);
  const idAt = idFirst ? 0 : replacement.length;
  if (idWidth === 8) rowView.setBigInt64(idAt, edit.parameterId, true);
  else rowView.setInt32(idAt, Number(BigInt.asIntN(32, edit.parameterId)), true);
  row.set(replacement, idFirst ? idWidth : 0);

  if (store.integer === 0n) {
    if (store.valueOffset < 0 || store.queuePosition < 0 || store.queuePosition > walk.queue.length || readU32(body, store.valueOffset) !== 0) {
      throw unverified("The empty parameter-store pointer could not be verified.");
    }
    const payload = new Uint8Array(4 + row.length);
    writeU32(payload, 0, 1);
    payload.set(row, 4);
    const start = store.queuePosition === walk.queue.length ? body.length : walk.queueStart[store.queuePosition]!;
    const pointer = new Uint8Array(6);
    writeU32(pointer, 0, 0xffffffff);
    new DataView(pointer.buffer).setUint16(4, tag, true);
    return replaceValue(replaceValue(body, start, 0, payload), store.valueOffset, 4, pointer);
  }

  const slot = storeSlot(walk, store);
  const ids = walk.captures.filter((c) => c.queueIndex === slot && c.declaringClass === valueClass(storage) && c.field === "m_paramId");
  const countAt = walk.queueStart[slot]!;
  const endAt = slot + 1 === walk.queue.length ? body.length : walk.queueStart[slot + 1]!;
  if (readU32(body, countAt) !== ids.length || ids.some((c) => c.valueOffset < countAt + 4 || c.valueOffset >= endAt) ||
    ids.some((c, i) => i + 1 < ids.length && c.integer >= ids[i + 1]!.integer)) {
    throw unverified("The existing parameter rows are not uniquely sorted by ID.");
  }
  const next = ids.findIndex((id) => id.integer > edit.parameterId);
  const insertAt = next < 0 ? endAt : ids[next]!.valueOffset - (idFirst ? 0 : 8);
  const updated = replaceValue(body, insertAt, 0, row);
  writeU32(updated, countAt, ids.length + 1);
  return updated;
}

function isElementId(walker: WideBlockWalker, field: SchemaField): boolean {
  return field.type === 14 && field.mods === 0 && field.ref !== null && walker.class(field.ref)?.name === "ElementId";
}

function storeSlot(walk: Walk, pointer: Capture): number {
  let slot = pointer.queuePosition;
  const tag = Number(pointer.integer);
  if (slot < 0) {
    slot = walk.queue.indexOf(tag);
    if (slot !== walk.queue.lastIndexOf(tag)) slot = -1;
  }
  if (pointer.integer <= 0n || slot < 0 || slot >= walk.queue.length || walk.queue[slot] !== tag) throw unverified("The root parameter store is ambiguous.");
  return slot;
}

export function replaceValue(body: Uint8Array, start: number, length: number, replacement: Uint8Array): Uint8Array {
  const out = new Uint8Array(body.length - length + replacement.length);
  out.set(body.subarray(0, start));
  out.set(replacement, start);
  out.set(body.subarray(start + length), start + replacement.length);
  return out;
}

function isProjectElementReferenceClass(name: string | undefined): boolean {
  return name === "BasicWallType" || name === "CoverType" || name === "Level" || name === "Family" || name === "FamilyInstance";
}

const normalizeXmlText = (value: string) => value.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

/**
 * RvtIO's `EditProjectInformation`: the XML is loaded and saved as `XDocument` does, so its bytes match RvtIO's; the
 * archive is deflated by fflate rather than .NET's `ZipArchive`, so the compressed bytes differ.
 */
function editProjectInformation(root: RvtRoot, pending: Pending, field: string, oldValue: string, newValue: string): Uint8Array | null {
  const source = pending.openMetadata(root, "ProjectInformation");
  if (!source) throw unverified("The ProjectInformation stream is missing.");
  let entry;
  let doc;
  try {
    entry = readSingleEntryZip(source);
    doc = loadXDocument(entry.data);
  } catch (error) {
    if (error instanceof XmlError) throw new RvtWriteRefused("unverified-parameter-storage", "The ProjectInformation stream could not be decoded.");
    throw error;
  }
  const atom = "http://www.w3.org/2005/Atom";
  const partAtom = "urn:schemas-autodesk-com:partatom";
  const values = elementsOf(elementsOf(elementsOf(elementsOf(doc.elements({ ns: atom, local: "entry" }), { ns: partAtom, local: "features" }),
    { ns: partAtom, local: "feature" }), { ns: partAtom, local: "group" }), { ns: atom, local: field })
    .filter((e) => e.attribute("type") === "system");
  const target = values.length === 1 ? values[0]! : null;
  if (!target || target.hasElements || normalizeXmlText(target.value) !== normalizeXmlText(oldValue)) {
    throw unverified(`The stored parameter and its ProjectInformation XML field '${field}' do not match.`);
  }
  if (oldValue === newValue) return null;
  target.value = newValue;
  return writeSingleEntryZip(entry, saveXDocument(doc));
}

/** The value a global parameter drives into an element property (agent C's `GlobalParameterWriter.PropertyValue`). */
export type DrivenValue = GlobalParameterWriter.PropertyValue;

/** RvtIO's `ParameterWriter.Plan`. */
export function plan(
  root: RvtRoot,
  tags: PartitionTags,
  idWidth: number,
  edit: Edit,
  pending: Pending,
  driven: DrivenValue | null = null,
): PlanResult | null {
  if (driven !== null && (edit.elementId === edit.parameterId || (!edit.userDefined && !isSupportedBuiltInGlobalProperty(edit.parameterId)))) {
    throw unverified("The global parameter does not control a verified project property.");
  }
  const clearing = edit.value === null && driven === null;
  const comments = !edit.userDefined && edit.parameter === BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS;
  const mark = !edit.userDefined && (edit.parameter === BuiltInParameter.ALL_MODEL_MARK || edit.parameter === BuiltInParameter.ALL_MODEL_TYPE_MARK);
  const typeIdentity = !edit.userDefined && isTypeIdentity(edit.parameter);
  const image = !edit.userDefined && isImage(edit.parameter);
  const projectInfo = !edit.userDefined && !comments && !mark && !typeIdentity && !image;
  const possibleGlobalEdit = edit.userDefined && edit.elementId === edit.parameterId;
  const schema = readTfSchema(root);
  if (!schema) throw unverified("The source schema could not be read exactly.");

  const formats = new FormatsSchema(schema);
  const table = ElemTableLayout.idWidth(formats) === idWidth ? readPagedGzipStream(root, "Global", "ElemTable") : null;
  const elements = table ? ElemTableLayout.tryParse(table, formats) : null;
  if (!elements) throw unverified("Global/ElemTable could not be read exactly.");
  const elementIds = new Set(elements.map((row) => row.id));
  if (!elementIds.has(edit.elementId)) throw new RvtWriteRefused("missing-element", `Element ${edit.elementId} was not found in the element table.`);
  if (!edit.userDefined && WallHeightWriter.isWallOrOpeningParameter(edit.parameter)) {
    return WallHeightWriter.plan(root, tags, idWidth, schema, elementIds, edit, pending);
  }
  if (edit.parameter === BuiltInParameter.DATUM_TEXT) return DatumNameWriter.plan(root, tags, idWidth, schema, elementIds, edit, pending);
  if (edit.parameter === BuiltInParameter.LEVEL_ELEV) return LevelElevationWriter.plan(root, tags, idWidth, schema, elementIds, edit, pending);
  if (edit.userDefined && !elementIds.has(edit.parameterId)) {
    throw new RvtWriteRefused("missing-parameter-definition", `Parameter definition ${edit.parameterId} was not found in the element table.`);
  }

  const cost = edit.parameterId === BigInt(BuiltInParameter.ALL_MODEL_COST);
  const walker = new WideBlockWalker(
    schema,
    (c, f) => {
      const pair = `${c.name}.${f.name}`;
      if (pair === "Element.m_id" || pair === "Element.m_pParamValueSetAString") return f.name;
      if (pair === "FamilySymbol.m_active" && edit.userDefined) return "FamilySymbol.m_active";
      if (pair === "ElementHeader.m_categroryId" || pair === "ElementHeader.m_designOptionId") return f.name;
      if (
        (c.name === "ParamValueDouble" || c.name === "ParamValueInt" || c.name === "ParamValueAString" || c.name === "ParamValueElementId") &&
        f.name === "m_paramId"
      ) return f.name;
      if (pair === "ParamValueAString.m_value") return f.name;
      if ((pair === "Element.m_pParamValueSetDouble" || pair === "ParamValueDouble.m_value") && cost) return f.name;
      return (
        (edit.userDefined || image ? UserParameterWriter.captureKey(c, f) : null) ??
        (image ? ImportedImageReference.captureKey(c, f) ?? LinkedImageReference.captureKey(c, f) : null) ??
        (!projectInfo ? LoadedFamilyParameterWriter.captureKey(c, f) : null) ??
        (edit.userDefined ? ParameterFormulaEvaluator.captureKey(c, f) : null) ??
        GlobalParameterWriter.captureKey(c, f)
      );
    },
    edit.userDefined ? ["ForgeTypeId"] : [],
  );
  const bindings = new Map<bigint, Uint8Array | null>();
  const imageId = image ? ImportedImageReference.readId(edit.value!) : -1n;
  const imageRecords = imageId > 0n ? new Map<bigint, Walk | null>() : null;
  const seenImageRecords = imageRecords !== null ? new Set<bigint>() : null;
  let imageTargetsLevel = false;
  const referenceId = edit.userDefined ? UserParameterWriter.referenceId(edit.value) : imageId > 0n ? imageId : null;
  let reference: Uint8Array | null = null;
  let sawReference = false;
  let sawReferenceHeader = false;
  let mainModelReference = false;
  const terminator = idWidth === 8 ? 0xffffffffffffffffn : 0xffffffffn;
  let definition: Uint8Array | null = null;
  let body: Uint8Array | null = null;
  let category: number | null = null;
  let sawHeader = false;
  let partition = -1;
  const globals = new Set<bigint>();

  const readMainModelHeader = (record: PartitionRecord): Walk | null => {
    const tag = bodyTag(record.body);
    if (walker.class(tag)?.name !== "ElementHeader") return null;
    const fields = walker.run(record.body, 0, record.body.length, tag, { rootOnly: true });
    return fields.rootRead && integer(fields, "m_designOptionId") === -1n ? fields : null;
  };

  scanPartitions(root, tags, idWidth, (number, record) => {
    if (record.block !== 0 || record.owner === terminator) return;
    if (!projectInfo && record.channel === 101) {
      if (referenceId !== null && record.owner === referenceId) {
        mainModelReference = !sawReferenceHeader && readMainModelHeader(record) !== null;
        sawReferenceHeader = true;
      }
      if (record.owner !== edit.elementId) return;
      if (sawHeader) {
        if (edit.userDefined) throw unverified(`Element ${edit.elementId} has more than one project header.`);
        category = null;
        return;
      }
      sawHeader = true;
      const fields = readMainModelHeader(record);
      const id = fields ? integer(fields, "m_categroryId") : null;
      if (id !== null && id >= -0x80000000n && id <= 0x7fffffffn) category = Number(id);
    }
    if (record.channel !== 102) return;
    if (!projectInfo && record.body.length >= 2 && walker.class(bodyTag(record.body))?.name === "ParamElemGlobal") {
      if (!elementIds.has(record.owner) || globals.has(record.owner)) throw unverified("A global parameter does not have a unique project record.");
      globals.add(record.owner);
    }
    if (imageRecords !== null && elementIds.has(record.owner)) {
      const id = record.owner;
      const tag = record.body.length >= 2 ? bodyTag(record.body) : -1;
      const name = walker.class(tag)?.name;
      if (seenImageRecords!.has(id)) imageRecords.set(id, null);
      else {
        seenImageRecords!.add(id);
        if (name === "ImageHolder" || (id === imageId && (name === "ImageSymbol" || name === "Level"))) {
          imageRecords.set(id, walker.run(record.body, 0, record.body.length, tag));
          imageTargetsLevel ||= name === "Level";
        }
      }
    }
    if (edit.userDefined) {
      if (referenceId !== null && record.owner === referenceId && elementIds.has(referenceId)) {
        const referenceClass = record.body.length >= 2 ? walker.class(bodyTag(record.body))?.name : undefined;
        reference =
          !sawReference &&
          (referenceClass === "MaterialElem" || referenceClass === "NestedFamSymRefElem" || referenceClass === "FamilySymbol" ||
            isProjectElementReferenceClass(referenceClass))
            ? record.body
            : null;
        sawReference = true;
      }
      if (record.owner === edit.parameterId) {
        if (definition !== null) throw unverified(`Parameter definition ${edit.parameterId} has more than one project record.`);
        definition = record.body;
      }
      if (record.body.length >= 2 && elementIds.has(record.owner) && walker.class(bodyTag(record.body))?.name === "ParamBinding") {
        bindings.set(record.owner, bindings.has(record.owner) ? null : record.body);
      }
    }
    if (record.owner !== edit.elementId) return;
    if (body !== null) throw unverified(`Element ${edit.elementId} has more than one project record.`);
    body = record.body;
    partition = number;
  }, pending);

  // Assigned in the scan callback, which the compiler does not follow.
  const found = body as Uint8Array | null;
  if (found === null) throw unverified(`No project record was found for element ${edit.elementId}.`);
  const elementBody: Uint8Array = found;
  const classId = elementBody.length < 2 ? -1 : bodyTag(elementBody);
  const ownerClass = walker.class(classId)?.name;
  if (ownerClass === "ParamElemGlobal") {
    if (!possibleGlobalEdit) throw new RvtWriteRefused("unsupported-parameter-owner", "Use the global parameter's element ID for both IDs.");
    return GlobalParameterWriter.plan(root, tags, idWidth, walker, elementIds, globals, edit, pending, partition, elementBody, classId);
  }
  const loadedFamily = ownerClass === "FamilyInstance" || ownerClass === "FamilySymbol";
  const doorWindowFurniture =
    category === BuiltInCategory.OST_Doors || category === BuiltInCategory.OST_Windows || category === BuiltInCategory.OST_Furniture;
  const loadedCategoryIdentity = typeIdentity && !mark && ownerClass === "FamilySymbol" && doorWindowFurniture;
  const loadedCategoryInstance = (comments || image) && ownerClass === "FamilyInstance" && doorWindowFurniture;
  if (!edit.userDefined) {
    const p = edit.parameter;
    const allowed =
      p === BuiltInParameter.ALL_MODEL_MARK ? ownerClass === "SWall" || ownerClass === "FamilyInstance"
        : p === BuiltInParameter.ALL_MODEL_TYPE_MARK ? ownerClass === "BasicWallType" || ownerClass === "FamilySymbol"
          : p === BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS ? ownerClass === "SWall" || ownerClass === "FamilyInstance"
            : p === BuiltInParameter.ALL_MODEL_IMAGE ? ownerClass === "SWall" || ownerClass === "RoomElem" || ownerClass === "FamilyInstance"
              : p === BuiltInParameter.ALL_MODEL_TYPE_IMAGE ? ownerClass === "BasicWallType"
                : p === BuiltInParameter.FIRE_RATING
                  ? ownerClass === "BasicWallType" || (ownerClass === "FamilySymbol" && category === BuiltInCategory.OST_Doors)
                  : typeIdentity ? ownerClass === "BasicWallType" || ownerClass === "FamilySymbol"
                    : ownerClass === "ProjectInfo";
    if (!allowed) throw new RvtWriteRefused("unsupported-parameter-owner", `${builtInParameterName(p)} cannot be written on this element class.`);
  }
  if ((mark || typeIdentity || image) && (ownerClass === "SWall" || ownerClass === "BasicWallType") && category !== BuiltInCategory.OST_Walls) {
    throw unverified("The wall's category or design option could not be verified for writing.");
  }
  if (image && ownerClass === "RoomElem" && category !== BuiltInCategory.OST_Rooms) {
    throw unverified("The room's category or design option could not be verified for writing.");
  }
  if (!edit.userDefined && !mark && loadedFamily && !loadedCategoryIdentity && !loadedCategoryInstance && category !== BuiltInCategory.OST_GenericModel) {
    throw unverified("The built-in parameter's availability and writability have not been verified for this family category.");
  }
  const walk = walker.run(elementBody, 0, elementBody.length, classId);
  if (!walk.exact || !walk.captures.some((c) => c.atRoot && c.declaringClass === "Element" && c.field === "m_id" && c.integer === edit.elementId)) {
    throw unverified("The element record could not be read exactly.");
  }
  if (driven !== null && !edit.userDefined) {
    const master = integer(walk, "FamilySymbol.m_masterId");
    const release = SchemaRelease.fromSchema(formats);
    const supportedOwner = comments
      ? release !== null && release >= 2022 &&
        ((ownerClass === "SWall" && category === BuiltInCategory.OST_Walls) ||
          (ownerClass === "FamilyInstance" && category === BuiltInCategory.OST_GenericModel))
      : ownerClass === "FamilySymbol" && (doorWindowFurniture || category === BuiltInCategory.OST_GenericModel) &&
        master !== null && (master === -1n || master > 0n);
    if (!supportedOwner) throw unverified("This built-in global association has not been verified for the element class, category, and release.");
  }
  if (!projectInfo) {
    if (walk.queue.some((tag) => walker.isA(tag, "GroupMembership"))) {
      throw unverified("The element has a group membership that has not been verified for writing.");
    }
    GlobalParameterWriter.verifyElementParameter(walker, walk, idWidth, elementIds, globals, edit.parameterId, driven?.globalId ?? null);
  }

  const referenceBody = reference as Uint8Array | null;
  const targetTag = referenceBody === null ? -1 : bodyTag(referenceBody);
  const targetClass = walker.class(targetTag)?.name;
  const target = referenceBody === null ? null : walker.run(referenceBody, 0, referenceBody.length, targetTag);
  const material = target !== null && referenceId !== null && UserParameterWriter.materialName(walker, target, referenceId) !== null ? referenceId : null;
  const localElementReference =
    mainModelReference && isProjectElementReferenceClass(targetClass) && target !== null && target.exact && target.emptyEntityAt < 0 &&
    integer(target, "m_id") === referenceId &&
    (targetClass !== "Family" || integer(target, "FamilyBase.m_inPlace") === 0n) &&
    (targetClass !== "FamilyInstance" || integer(target, "FamilyInstance.m_superInstanceId") === -1n)
      ? referenceId
      : null;
  const definitionBody = definition as Uint8Array | null;
  const hasProjectBinding = edit.userDefined && UserParameterWriter.hasProjectBinding(walker, definitionBody);
  let sharedProjectReference = false;
  let projectReference: ProjectFamilyReference | null = null;
  if (
    (ownerClass === "FamilySymbol" || ownerClass === "FamilyInstance" || ownerClass === "SWall" || ownerClass === "BasicWallType" ||
      ownerClass === "RoomElem") &&
    targetClass === "FamilySymbol" && UserParameterWriter.isFamilyTypeDefinition(walker, definitionBody)
  ) {
    const definitionClass = walker.class(bodyTag(definitionBody!))?.name;
    sharedProjectReference = driven === null && hasProjectBinding && definitionClass === "ParamElemExternal";
    if (sharedProjectReference) {
      UserParameterWriter.readBoundDefinition(walker, ownerClass, category, definitionBody, bindings, edit, false);
    } else {
      UserParameterWriter.readDefinition(walker, definitionBody!, edit);
    }
    const familyId = target !== null ? integer(target, "FamilySymbol.m_familyId") : null;
    if (target === null || !target.exact || target.emptyEntityAt >= 0 || referenceId === null || integer(target, "m_id") !== referenceId ||
      integer(target, "FamilySymbol.m_masterId") !== -1n || integer(target, "FamilySymbol.m_ownerInstanceId") !== -1n ||
      familyId === null || familyId <= 0n) {
      throw unverified("The reference does not identify a primary project family type.");
    }
    if (integer(target, "FamilySymbol.m_active") !== 1n) {
      throw unverified("Assigning this reference requires activating and regenerating the target family type.");
    }
    const referringType =
      driven === null && ownerClass === "FamilySymbol" && definitionClass === "ParamElemFamily" &&
      integer(walk, "FamilySymbol.m_masterId") === -1n && integer(walk, "FamilySymbol.m_ownerInstanceId") === -1n &&
      integer(walk, "FamilySymbol.m_active") === 1n
        ? edit.elementId
        : null;
    projectReference = ProjectFamilyReference.read(root, tags, idWidth, schema, elementIds, referenceId, familyId, pending, referringType,
      !sharedProjectReference);
  }
  const symbolMaster = integer(walk, "FamilySymbol.m_masterId");
  const projectBoundAssignment =
    edit.userDefined && loadedFamily && !clearing &&
    ((ownerClass === "FamilySymbol" && symbolMaster !== null && symbolMaster > 0n) || hasProjectBinding);
  if (edit.userDefined && loadedFamily && !clearing && !projectBoundAssignment) {
    return LoadedFamilyParameterWriter.plan(root, tags, idWidth, walker, elementIds, globals, category, definitionBody, edit, material, target,
      projectReference, partition, elementBody, walk, pending, ownerClass === "FamilyInstance", driven);
  }

  if (imageRecords !== null && (!mainModelReference || !isVerifiedImageTarget(imageRecords))) {
    throw new RvtWriteRefused("invalid-parameter-value", "The image ID does not identify a verified local image or level in this project.");
  }
  let storage: StorageType;
  let replacement: Uint8Array;
  let quantity: UnitType | null;
  if (driven !== null) {
    ({ storage, replacement, quantity } = prepareDriven(driven));
  } else if (edit.userDefined) {
    ({ storage, replacement, quantity } = UserParameterWriter.prepare(walker, ownerClass, category, definitionBody, bindings, edit, idWidth,
      material, target, projectReference, localElementReference));
  } else if (cost) {
    storage = StorageType.Double;
    replacement = encodeCost(edit.value!);
    quantity = UnitType.UT_Currency;
  } else if (image) {
    storage = StorageType.ElementId;
    replacement = UserParameterWriter.encodeElementId(imageId, idWidth);
    quantity = null;
  } else {
    storage = StorageType.String;
    replacement = encodeText(edit.value!);
    quantity = null;
  }
  const genericNamedIdentity =
    typeIdentity && !mark && ownerClass === "FamilySymbol" && category === BuiltInCategory.OST_GenericModel &&
    walk.captures.some((c) => c.declaringClass === "NamedParam" && c.field === "m_paramId" && c.integer === edit.parameterId);
  const checkTypeIdentity = loadedCategoryIdentity || genericNamedIdentity;
  if (checkTypeIdentity) {
    const identity = LoadedFamilyParameterWriter.tryPlanTypeIdentity(root, tags, idWidth, walker, elementIds, globals, category, edit, walk,
      storage, replacement, pending, driven);
    if (identity !== false) return identity.plan;
  }
  if (loadedFamily && !checkTypeIdentity) {
    LoadedFamilyParameterWriter.verifyLocalValueEdit(root, tags, idWidth, walker, elementIds, category, edit, walk, storage, target,
      sharedProjectReference ? null : projectReference, pending, ownerClass === "FamilyInstance");
  }
  const original = findValue(walker, walk, edit, storage);
  if (clearing) {
    if (walk.emptyEntityAt >= 0) throw unverified("The parameter store could not be read exactly for clearing.");
    if (original === null) return null;
    const cleared = removeValue(walk, elementBody, idWidth, storage, original);
    const clearedWalk = walker.run(cleared, 0, cleared.length, classId);
    if (clearedWalk.emptyEntityAt >= 0 || findValue(walker, clearedWalk, edit, storage) !== null) {
      throw unverified("The cleared parameter store could not be read back exactly.");
    }
    return planResult([recordEdit(partition, 102, edit.elementId, cleared)]);
  }
  let xml: Uint8Array | null = null;
  let updated: Uint8Array;
  if (original !== null) {
    const stored = original.value;
    if (projectInfo) xml = editProjectInformation(root, pending, FIELDS.get(edit.parameter)!, stored.text!, edit.value!);
    const length = storage === StorageType.String ? 4 + 2 * stored.text!.length : replacement.length;
    const current = elementBody.subarray(stored.valueOffset, stored.valueOffset + length);
    if (driven !== null && !sameBytes(current, driven.previous)) throw unverified("The controlled property disagrees with the saved global value.");
    if (quantity === UnitType.UT_Currency || ParameterMeasurement.isAdditionalSpec(quantity)) {
      ParameterFormulaEvaluator.verifyStableChange(stored.real, new DataView(replacement.buffer, replacement.byteOffset, 8).getFloat64(0, true));
    }
    if (sameBytes(current, replacement)) return null;
    updated = replaceValue(elementBody, stored.valueOffset, length, replacement);
  } else {
    if (driven !== null) throw unverified("The controlled property has no verified saved value.");
    if (walk.emptyEntityAt >= 0 || projectInfo || (comments && ownerClass === "SWall" && category !== BuiltInCategory.OST_Walls)) {
      throw unverified("The first value requires a verified main-model element and parameter store.");
    }
    updated = insertValue(formats, walker, walk, elementBody, idWidth, edit, storage, replacement);
  }

  const verified = walker.run(updated, 0, updated.length, classId);
  const readBack = findValue(walker, verified, edit, storage)?.value ?? null;
  if (readBack === null || (original !== null && readBack.valueOffset !== original.value.valueOffset) ||
    readBack.valueOffset > updated.length - replacement.length ||
    !sameBytes(updated.subarray(readBack.valueOffset, readBack.valueOffset + replacement.length), replacement)) {
    throw unverified("The updated parameter could not be read back.");
  }
  return planResult([recordEdit(partition, 102, edit.elementId, updated)], xml === null ? null : { path: "ProjectInformation", bytes: xml });

  function isVerifiedImageTarget(records: Map<bigint, Walk | null>): boolean {
    if (imageTargetsLevel) {
      const level = records.get(imageId);
      return !!level && level.exact && level.emptyEntityAt < 0 && integer(level, "m_id") === imageId;
    }
    return ImportedImageReference.readName(walker, records, imageId) !== null || LinkedImageReference.isVerifiedTarget(walker, records, imageId);
  }

  function prepareDriven(value: DrivenValue): { storage: StorageType; replacement: Uint8Array; quantity: UnitType | null } {
    if (!edit.userDefined) {
      const format = cost
        ? new FormulaParameterStorage(StorageType.Double, UnitType.UT_Currency, ParameterFormulaEvaluator.ValueKind.Number)
        : new FormulaParameterStorage(StorageType.String, UnitType.UT_Number, ParameterFormulaEvaluator.ValueKind.Text);
      value.verifyFormat(format);
      return { storage: format.storage, replacement: value.replacement, quantity: null };
    }
    const { walk: definitionWalk, slot } = UserParameterWriter.readBoundDefinition(walker, ownerClass, category, definitionBody, bindings, edit, false);
    const targetFormat = FormulaParameterStorage.read(walker, definitionWalk, slot, true);
    const release = SchemaRelease.fromSchema(formats);
    value.verifyFormat(targetFormat, release !== null && release >= 2022);
    return { storage: targetFormat.storage, replacement: value.replacement, quantity: targetFormat.unit };
  }
}

export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

/** The schema as a `SchemaDocument`, for writers that take it. */
export type { SchemaDocument };
