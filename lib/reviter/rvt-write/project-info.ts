/**
 * Writing Project Information text fields (Project Name, Number, Address,
 * Status, Issue Date, Client Name) into an RVT file without Revit.
 *
 * The value lives in two places, as RvtIO's `ParameterWriter` describes:
 * - the `ProjectInfo` element's record on channel 102 of a `Partitions/<n>` stream;
 * - the matching system field of the `.project.xml` inside the
 *   `ProjectInformation` ZIP stream.
 * Both are updated together, and the stored value must agree with the XML
 * field before anything is written.
 *
 * In the record the text fields form a table of
 * `[u32 count] count x ([i64 built-in parameter id] [u32 n] [n UTF-16LE units])`.
 * RvtIO finds the value with a schema-driven walk of the record. This writer
 * uses a narrower check instead:
 * - the record's class tag must be the schema's `ProjectInfo`;
 * - exactly one offset in the body must parse as a complete table of built-in
 *   ids holding the parameter;
 * - the parameter must occur once in that table;
 * - its text must equal the XML field.
 * Anything else is refused, never guessed.
 */

import { deflateSync, gunzipSync, inflateSync } from "fflate";

import { parseBasicFileInfoProperties } from "../basic-file-info.ts";
import { elementIdBytesFromSchema } from "../element-id-width.ts";
import { stripRevitPageChecksums } from "../revit-container.ts";
import { readSchema, schemaClassesByName, schemaClassIndex } from "../schema-reader.ts";
import { patchCompoundFile, readCfbLayout, readCfbStream, verifyPatchedCompoundFile } from "./cfb-patch.ts";
import { crc32, editPartition, partitionTagsFromSchema, readPartition, type PartitionTags } from "./partition-stream.ts";

export const PROJECT_INFO_FIELDS = {
  PROJECT_NAME: { id: -1006317, xml: "Project_Name" },
  PROJECT_NUMBER: { id: -1006316, xml: "Project_Number" },
  PROJECT_ADDRESS: { id: -1006318, xml: "Project_Address" },
  CLIENT_NAME: { id: -1006319, xml: "Client_Name" },
  PROJECT_STATUS: { id: -1006320, xml: "Project_Status" },
  PROJECT_ISSUE_DATE: { id: -1006321, xml: "Project_Issue_Date" },
} as const;

export type ProjectInfoField = keyof typeof PROJECT_INFO_FIELDS;

export type RvtWriteRefusalCode =
  | "workshared-model"
  | "cloud-model"
  | "missing-metadata"
  | "unsupported-release"
  | "missing-schema"
  | "partition-framing-failed"
  | "missing-element"
  | "unsupported-parameter"
  | "invalid-parameter-value"
  | "unverified-parameter-storage";

/** A write refused before anything was produced; `code` follows RvtIO's refusal codes. */
export class RvtWriteRefused extends Error {
  readonly code: RvtWriteRefusalCode;
  constructor(code: RvtWriteRefusalCode, message: string) {
    super(message);
    this.name = "RvtWriteRefused";
    this.code = code;
  }
}

export type ProjectInfoWriteResult = {
  bytes: Uint8Array;
  release: number;
  elementId: bigint;
  partition: string;
  field: ProjectInfoField;
  previous: string;
  value: string;
  changedStreams: string[];
};

type SourceContext = {
  file: Uint8Array;
  layout: ReturnType<typeof readCfbLayout>;
  release: number;
  tags: PartitionTags;
  idWidth: 4 | 8;
  projectInfoClass: number;
};

function openSource(file: Uint8Array): SourceContext {
  const layout = readCfbLayout(file);
  const has = (path: string) => layout.entries.some((entry) => entry.kind === "stream" && entry.path === path);
  if (!has("BasicFileInfo") || !has("ProjectInformation")) {
    throw new RvtWriteRefused("missing-metadata", "BasicFileInfo or ProjectInformation is missing.");
  }
  const info = parseBasicFileInfoProperties(readCfbStream(file, "BasicFileInfo", layout));
  if (info.isSingleUserCloudModel === undefined || info.worksharing === undefined || info.format === undefined) {
    throw new RvtWriteRefused("missing-metadata", "BasicFileInfo lacks its sharing, hosting or release fields.");
  }
  if (info.isSingleUserCloudModel) throw new RvtWriteRefused("cloud-model", "Cloud models are not written.");
  if (info.worksharing !== "Not enabled") throw new RvtWriteRefused("workshared-model", "Workshared models are not written.");
  if (info.format < 2020 || info.format > 2027) {
    throw new RvtWriteRefused("unsupported-release", `Revit ${info.format} is outside 2020 to 2027.`);
  }
  if (!has("Formats/Latest")) throw new RvtWriteRefused("missing-schema", "Formats/Latest is missing.");
  let schemaBytes: Uint8Array;
  try {
    schemaBytes = gunzipSync(stripRevitPageChecksums(readCfbStream(file, "Formats/Latest", layout)));
  } catch {
    throw new RvtWriteRefused("missing-schema", "Formats/Latest could not be inflated.");
  }
  const schema = readSchema(schemaBytes);
  if (!schema.ok) throw new RvtWriteRefused("missing-schema", `Formats/Latest could not be read: ${schema.error}.`);
  const idWidth = elementIdBytesFromSchema(schema.schema.classes);
  const expectedWidth = info.format >= 2024 ? 8 : 4;
  if (idWidth !== expectedWidth) {
    throw new RvtWriteRefused("unsupported-release", `The schema's element id width ${idWidth} does not fit Revit ${info.format}.`);
  }
  const projectInfoClass = schemaClassIndex(schemaClassesByName(schema.schema), "ProjectInfo");
  if (projectInfoClass < 0) throw new RvtWriteRefused("missing-schema", "Formats/Latest has no ProjectInfo class.");
  let tags: PartitionTags;
  try {
    tags = partitionTagsFromSchema(schemaBytes);
  } catch (error) {
    throw new RvtWriteRefused("missing-schema", (error as Error).message);
  }
  return { file, layout, release: info.format, tags, idWidth, projectInfoClass };
}

type TableEntry = { id: number; valueOffset: number; units: number; text: string };

function u32(bytes: Uint8Array, at: number): number {
  return (bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16) | (bytes[at + 3]! << 24)) >>> 0;
}

/** The text table at `offset`, or null when the bytes there are not one. Ids must be built-in (negative). */
function tableAt(body: Uint8Array, offset: number): TableEntry[] | null {
  if (offset + 4 > body.length) return null;
  const count = u32(body, offset);
  if (count === 0 || count > 4096) return null;
  const entries: TableEntry[] = [];
  let at = offset + 4;
  for (let i = 0; i < count; i += 1) {
    if (at + 12 > body.length) return null;
    const low = u32(body, at);
    const high = u32(body, at + 4);
    if (high !== 0xffffffff || low < 0x80000000) return null;
    const id = low - 0x100000000;
    if (id < -3_000_000 || id > -1) return null;
    const units = u32(body, at + 8);
    if (units > 1_000_000 || at + 12 + 2 * units > body.length) return null;
    let text = "";
    for (let k = 0; k < units; k += 1) text += String.fromCharCode(body[at + 12 + 2 * k]! | (body[at + 13 + 2 * k]! << 8));
    entries.push({ id, valueOffset: at + 8, units, text });
    at += 12 + 2 * units;
  }
  return entries;
}

function findTableEntry(body: Uint8Array, parameterId: number): TableEntry {
  const found: TableEntry[] = [];
  for (let offset = 2; offset + 16 <= body.length; offset += 1) {
    const table = tableAt(body, offset);
    if (!table) continue;
    const matches = table.filter((entry) => entry.id === parameterId);
    if (matches.length > 1) throw new RvtWriteRefused("unverified-parameter-storage", "The parameter occurs twice in its table.");
    if (matches.length === 1) found.push(matches[0]!);
  }
  if (found.length !== 1) {
    throw new RvtWriteRefused(
      "unverified-parameter-storage",
      found.length ? "The ProjectInfo record holds more than one candidate text table." : "The ProjectInfo record holds no stored value for this parameter.",
    );
  }
  return found[0]!;
}

function utf16(value: string): Uint8Array {
  const out = new Uint8Array(4 + 2 * value.length);
  new DataView(out.buffer).setUint32(0, value.length, true);
  for (let i = 0; i < value.length; i += 1) {
    const unit = value.charCodeAt(i);
    out[4 + 2 * i] = unit & 0xff;
    out[5 + 2 * i] = unit >>> 8;
  }
  return out;
}

function validateText(value: string): void {
  if (!value.isWellFormed()) {
    throw new RvtWriteRefused("invalid-parameter-value", "The text holds an unpaired surrogate.");
  }
  // Line breaks are CRLF, written raw into the XML as Revit writes them (Snowdon's multi-line address). Otherwise
  // the XML 1.0 character range without control characters.
  if (/[\u0000-\u0008\u000a-\u001f\ufffe\uffff]/.test(value.replace(/\r\n/g, ""))) {
    throw new RvtWriteRefused(
      "invalid-parameter-value",
      "The text contains a control character, or a line break that is not CRLF, which the stored XML cannot carry.",
    );
  }
}

const XML_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function xmlUnescape(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-z]+);/g, (whole, name: string) => {
    if (name.startsWith("#x")) return String.fromCodePoint(Number.parseInt(name.slice(2), 16));
    if (name.startsWith("#")) return String.fromCodePoint(Number.parseInt(name.slice(1), 10));
    return XML_ENTITIES[name] ?? whole;
  });
}

function xmlEscape(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

type ZipEntry = {
  name: Uint8Array;
  versionMadeBy: number;
  versionNeeded: number;
  flags: number;
  time: number;
  date: number;
  internalAttributes: number;
  externalAttributes: number;
  data: Uint8Array;
};

/** The single entry of the ProjectInformation ZIP, with the header fields Revit wrote. */
function readSingleEntryZip(zip: Uint8Array): ZipEntry {
  const fail = (why: string): never => {
    throw new RvtWriteRefused("unverified-parameter-storage", `The ProjectInformation archive layout is unsupported: ${why}.`);
  };
  let eocd = -1;
  for (let at = zip.length - 22; at >= Math.max(0, zip.length - 22 - 65535); at -= 1) {
    if (u32(zip, at) === 0x06054b50) {
      eocd = at;
      break;
    }
  }
  if (eocd < 0) fail("no end of central directory");
  const u16 = (at: number) => zip[at]! | (zip[at + 1]! << 8);
  if (u16(eocd + 8) !== 1 || u16(eocd + 10) !== 1) fail("more than one entry");
  const central = u32(zip, eocd + 16);
  if (u32(zip, central) !== 0x02014b50) fail("bad central header");
  const method = u16(central + 10);
  const flags = u16(central + 8);
  if (method !== 8 || (flags & 0x0009) !== 0) fail("not a plain deflated entry");
  const compressedSize = u32(zip, central + 20);
  const size = u32(zip, central + 24);
  const nameLength = u16(central + 28);
  if (u16(central + 30) !== 0 || u16(central + 32) !== 0) fail("extra fields or comments");
  const local = u32(zip, central + 42);
  if (u32(zip, local) !== 0x04034b50 || u16(local + 26) !== nameLength || u16(local + 28) !== 0) fail("bad local header");
  const name = zip.slice(central + 46, central + 46 + nameLength);
  if (!new TextDecoder().decode(name).endsWith(".project.xml")) fail("entry is not a .project.xml");
  const start = local + 30 + nameLength;
  const data = inflateSync(zip.subarray(start, start + compressedSize));
  if (data.length !== size || crc32(data) !== u32(zip, central + 16)) fail("entry fails its CRC");
  return {
    name,
    versionMadeBy: u16(central + 4),
    versionNeeded: u16(central + 6),
    flags,
    time: u16(central + 12),
    date: u16(central + 14),
    internalAttributes: u16(central + 36),
    externalAttributes: u32(zip, central + 38),
    data,
  };
}

function writeSingleEntryZip(entry: ZipEntry, data: Uint8Array): Uint8Array {
  const compressed = deflateSync(data, { level: 9 });
  const crc = crc32(data);
  const n = entry.name.length;
  const out = new Uint8Array(30 + n + compressed.length + 46 + n + 22);
  const view = new DataView(out.buffer);
  let at = 0;
  const w16 = (value: number) => {
    view.setUint16(at, value, true);
    at += 2;
  };
  const w32 = (value: number) => {
    view.setUint32(at, value >>> 0, true);
    at += 4;
  };
  const header = (central: boolean) => {
    w32(central ? 0x02014b50 : 0x04034b50);
    if (central) w16(entry.versionMadeBy);
    w16(entry.versionNeeded);
    w16(entry.flags);
    w16(8);
    w16(entry.time);
    w16(entry.date);
    w32(crc);
    w32(compressed.length);
    w32(data.length);
    w16(n);
    w16(0);
  };
  header(false);
  out.set(entry.name, at);
  at += n;
  out.set(compressed, at);
  at += compressed.length;
  const central = at;
  header(true);
  w16(0); // comment
  w16(0); // disk
  w16(entry.internalAttributes);
  w32(entry.externalAttributes);
  w32(0); // local header offset
  out.set(entry.name, at);
  at += n;
  w32(0x06054b50);
  w16(0);
  w16(0);
  w16(1);
  w16(1);
  w32(46 + n);
  w32(central);
  w16(0);
  return out;
}

function projectXmlField(xml: string, field: string): { start: number; end: number; text: string } {
  const pattern = new RegExp(`<${field}\\b([^>]*)>([^<]*)</${field}>`, "g");
  const matches = [...xml.matchAll(pattern)].filter((match) => /\btype="system"/.test(match[1]!));
  if (matches.length !== 1) {
    throw new RvtWriteRefused("unverified-parameter-storage", `The ProjectInformation XML holds ${matches.length} system fields '${field}'.`);
  }
  const match = matches[0]!;
  const start = match.index! + match[0].indexOf(">") + 1;
  return { start, end: start + match[2]!.length, text: xmlUnescape(match[2]!) };
}

function locateProjectInfo(context: SourceContext): { partition: string; owner: bigint; body: Uint8Array } {
  const found: Array<{ partition: string; owner: bigint; body: Uint8Array }> = [];
  for (const entry of context.layout.entries) {
    if (entry.kind !== "stream" || !/^Partitions\/\d+$/.test(entry.path)) continue;
    let records;
    try {
      records = readPartition(readCfbStream(context.file, entry.path, context.layout), context.tags, context.idWidth);
    } catch (error) {
      throw new RvtWriteRefused("partition-framing-failed", `${entry.path}: ${(error as Error).message}`);
    }
    for (const record of records) {
      if (record.block !== 0 || record.channel !== 102 || record.body.length < 2) continue;
      if ((record.body[0]! | (record.body[1]! << 8)) === context.projectInfoClass) {
        found.push({ partition: entry.path, owner: record.owner, body: record.body });
      }
    }
  }
  if (found.length !== 1) {
    throw new RvtWriteRefused("missing-element", `The project holds ${found.length} ProjectInfo records; exactly one is written.`);
  }
  return found[0]!;
}

/** The current value of a Project Information text field, checked against the ProjectInformation XML. */
export function readProjectInfoField(file: Uint8Array, field: ProjectInfoField): string {
  const context = openSource(file);
  const { body } = locateProjectInfo(context);
  const definition = PROJECT_INFO_FIELDS[field];
  const stored = findTableEntry(body, definition.id);
  const xml = new TextDecoder().decode(readSingleEntryZip(readCfbStream(file, "ProjectInformation", context.layout)).data);
  if (projectXmlField(xml, definition.xml).text !== stored.text) {
    throw new RvtWriteRefused("unverified-parameter-storage", `The stored ${field} and its ProjectInformation XML field do not match.`);
  }
  return stored.text;
}

/**
 * A copy of the RVT file with one Project Information text field set. Every
 * stream but the ProjectInfo element's partition and `ProjectInformation`
 * keeps its bytes; the result is read back before it is returned.
 */
export function setProjectInfoField(file: Uint8Array, field: ProjectInfoField, value: string): ProjectInfoWriteResult {
  const definition = PROJECT_INFO_FIELDS[field];
  if (!definition) throw new RvtWriteRefused("unsupported-parameter", `Writing ${String(field)} has not been verified.`);
  validateText(value);
  const context = openSource(file);
  const located = locateProjectInfo(context);
  const stored = findTableEntry(located.body, definition.id);

  const zipEntry = readSingleEntryZip(readCfbStream(file, "ProjectInformation", context.layout));
  const xml = new TextDecoder("utf-8", { fatal: true }).decode(zipEntry.data);
  const xmlField = projectXmlField(xml, definition.xml);
  if (xmlField.text !== stored.text) {
    throw new RvtWriteRefused("unverified-parameter-storage", `The stored ${field} and its ProjectInformation XML field do not match.`);
  }
  const base = {
    release: context.release,
    elementId: located.owner,
    partition: located.partition,
    field,
    previous: stored.text,
    value,
  };
  if (stored.text === value) return { ...base, bytes: file.slice(), changedStreams: [] };

  const oldLength = 4 + 2 * stored.units;
  const body = new Uint8Array(located.body.length - oldLength + 4 + 2 * value.length);
  body.set(located.body.subarray(0, stored.valueOffset));
  body.set(utf16(value), stored.valueOffset);
  body.set(located.body.subarray(stored.valueOffset + oldLength), stored.valueOffset + 4 + 2 * value.length);
  if (findTableEntry(body, definition.id).text !== value) {
    throw new RvtWriteRefused("unverified-parameter-storage", "The updated record could not be read back.");
  }

  const newXml = xml.slice(0, xmlField.start) + xmlEscape(value) + xml.slice(xmlField.end);
  const projectInformation = writeSingleEntryZip(zipEntry, new TextEncoder().encode(newXml));
  const partition = editPartition(
    readCfbStream(file, located.partition, context.layout),
    context.tags,
    context.idWidth,
    [{ block: 0, channel: 102, owner: located.owner, body }],
  );
  const replacements = new Map([
    [located.partition, partition],
    ["ProjectInformation", projectInformation],
  ]);
  const bytes = patchCompoundFile(file, replacements);
  verifyPatchedCompoundFile(file, bytes, replacements);
  if (readProjectInfoField(bytes, field) !== value) {
    throw new RvtWriteRefused("unverified-parameter-storage", "The written file does not read back the new value.");
  }
  return { ...base, bytes, changedStreams: [...replacements.keys()] };
}
