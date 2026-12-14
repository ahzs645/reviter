/**
 * Opening an RVT file for writing: the checks every writer makes first (the
 * capability matrix of RvtIO's `docs/writing.md`), the schema, the partition
 * framing classes and a scan of the project's own records.
 */

import { gunzipSync } from "fflate";

import { parseBasicFileInfoProperties } from "../basic-file-info.ts";
import { decodeElementOwnership } from "../element-relations.ts";
import { elementIdBytesFromSchema } from "../element-id-width.ts";
import { stripRevitPageChecksums } from "../revit-container.ts";
import { readSchema, type SchemaStream } from "../schema-reader.ts";
import { readCfbLayout, readCfbStream, type CfbLayout } from "./cfb-patch.ts";
import { partitionTagsFromSchema, readPartition, type PartitionRecord, type PartitionTags } from "./partition-stream.ts";
import { RecordWalker, type RecordWalk } from "./record-walker.ts";

export type RvtWriteRefusalCode =
  | "workshared-model"
  | "cloud-model"
  | "missing-metadata"
  | "unsupported-release"
  | "missing-schema"
  | "partition-framing-failed"
  | "missing-element"
  | "missing-parameter-definition"
  | "unsupported-parameter"
  | "unsupported-parameter-owner"
  | "read-only-parameter"
  | "invalid-parameter-value"
  | "unverified-parameter-storage"
  // RvtIO's other refusal codes, raised by the port in ./rvtio/.
  | "unsupported-parameter-clear"
  | "unsupported-parameter-file"
  | "missing-family-type"
  | "relative-reference-relocation"
  | "unreadable-transmission-data"
  | "unknown-file-kind"
  | "unrecognised-release"
  | "release-mismatch"
  | "missing-framing-markers"
  | "unknown-id-width"
  | "missing-partitions"
  | "partition-checksum-failed"
  | "corrupt-page-parity"
  | "unreadable-paged-stream"
  | "invalid-stream-target"
  | "invalid-record-target"
  | "missing-partition"
  | "missing-record"
  | "duplicate-edit"
  | "invalid-output-path"
  | "unsupported-construct"
  | "unrecognized-reference"
  | "degenerate-geometry";

/** A write refused before anything was produced; `code` follows RvtIO's refusal codes. */
export class RvtWriteRefused extends Error {
  readonly code: RvtWriteRefusalCode;
  constructor(code: RvtWriteRefusalCode, message: string) {
    super(message);
    this.name = "RvtWriteRefused";
    this.code = code;
  }
}

export type RvtWriteSource = {
  file: Uint8Array;
  layout: CfbLayout;
  release: number;
  schema: SchemaStream;
  tags: PartitionTags;
  idWidth: 4 | 8;
  walker: RecordWalker;
  /** Class index by name, or -1. */
  classIndex(name: string): number;
};

/** Checks the file against the write capability matrix and reads its schema. */
export function openRvtForWrite(file: Uint8Array): RvtWriteSource {
  const layout = readCfbLayout(file);
  const has = (path: string) => layout.entries.some((entry) => entry.kind === "stream" && entry.path === path);
  if (!has("BasicFileInfo")) throw new RvtWriteRefused("missing-metadata", "BasicFileInfo is missing.");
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
  const result = readSchema(schemaBytes);
  if (!result.ok) throw new RvtWriteRefused("missing-schema", `Formats/Latest could not be read: ${result.error}.`);
  const idWidth = elementIdBytesFromSchema(result.schema.classes);
  const expectedWidth = info.format >= 2024 ? 8 : 4;
  if (idWidth !== expectedWidth) {
    throw new RvtWriteRefused("unsupported-release", `The schema's element id width ${idWidth} does not fit Revit ${info.format}.`);
  }
  let tags: PartitionTags;
  try {
    tags = partitionTagsFromSchema(schemaBytes);
  } catch (error) {
    throw new RvtWriteRefused("missing-schema", (error as Error).message);
  }
  const walker = new RecordWalker(result.schema);
  if (walker.idWidth !== idWidth) throw new RvtWriteRefused("missing-schema", "The schema's Identifier width is inconsistent.");
  const byName = new Map<string, number>();
  for (const entry of result.schema.classes) if (!byName.has(entry.name)) byName.set(entry.name, entry.index);
  return {
    file,
    layout,
    release: info.format,
    schema: result.schema,
    tags,
    idWidth,
    walker,
    classIndex: (name) => byName.get(name) ?? -1,
  };
}

/** Every record of the project's own block (block 0, the null-key map) of every partition, with its partition. */
export function scanProjectRecords(
  source: RvtWriteSource,
  visit: (partition: string, record: PartitionRecord) => void,
): void {
  for (const entry of source.layout.entries) {
    if (entry.kind !== "stream" || !/^Partitions\/\d+$/.test(entry.path)) continue;
    let records: PartitionRecord[];
    try {
      records = readPartition(readCfbStream(source.file, entry.path, source.layout), source.tags, source.idWidth);
    } catch (error) {
      throw new RvtWriteRefused("partition-framing-failed", `${entry.path}: ${(error as Error).message}`);
    }
    for (const record of records) if (record.block === 0) visit(entry.path, record);
  }
}

/**
 * Every element id of `Global/ElemTable`, RvtIO's test of whether an element
 * exists. The table must decode completely.
 */
export function elementTableIds(source: RvtWriteSource): Set<bigint> {
  const path = source.layout.entries.find((entry) => entry.kind === "stream" && entry.path === "Global/ElemTable")?.path;
  if (!path) throw new RvtWriteRefused("unverified-parameter-storage", "Global/ElemTable is missing.");
  let table;
  try {
    // RvtIO's PagedGzipStream: once the page segments are removed the gzip
    // member starts at 0, or after an 8-byte prefix.
    const body = stripRevitPageChecksums(readCfbStream(source.file, path, source.layout));
    const gzip = (at: number) => body[at] === 0x1f && body[at + 1] === 0x8b && body[at + 2] === 0x08;
    const start = gzip(0) ? 0 : gzip(8) ? 8 : -1;
    if (start < 0) throw new Error("no gzip member");
    table = decodeElementOwnership(gunzipSync(body.subarray(start)));
  } catch {
    throw new RvtWriteRefused("unverified-parameter-storage", "Global/ElemTable could not be inflated.");
  }
  if (table.format === "unsupported" || table.decodedRecordCount + table.skippedLeadingRecordCount !== table.declaredRecordCount) {
    throw new RvtWriteRefused("unverified-parameter-storage", "Global/ElemTable could not be read exactly.");
  }
  return new Set(table.records.map((record) => BigInt(record.elementId)));
}

/**
 * The integer (or pointer class) of a field read exactly once in the root
 * fields (`queueIndex` -1) or in one queued object: RvtIO's `Integer`.
 */
export function walkInteger(walk: RecordWalk, declaring: string, field: string, queueIndex = -1): bigint | undefined {
  const matches = walk.captures.filter(
    (c) => c.queueIndex === queueIndex && c.declaringClass === declaring && c.field === field && !c.count,
  );
  return matches.length === 1 && (matches[0]!.kind === "integer" || matches[0]!.kind === "pointer")
    ? matches[0]!.integer
    : undefined;
}

/** The class tag a record body starts with, or -1. */
export function recordClass(body: Uint8Array): number {
  return body.length >= 2 ? body[0]! | (body[1]! << 8) : -1;
}

export function validateText(value: string): void {
  if (!value.isWellFormed()) {
    throw new RvtWriteRefused("invalid-parameter-value", "The text holds an unpaired surrogate.");
  }
  // Line breaks are CRLF, as Revit stores them (Snowdon's multi-line address). Otherwise the XML 1.0 character
  // range without control characters.
  if (/[\u0000-\u0008\u000a-\u001f￾￿]/.test(value.replace(/\r\n/g, ""))) {
    throw new RvtWriteRefused(
      "invalid-parameter-value",
      "The text contains a control character, or a line break that is not CRLF, which Revit's stored text cannot carry.",
    );
  }
}

/** `[u32 UTF-16 unit count][UTF-16LE units]`, Revit's stored text. */
export function encodeText(value: string): Uint8Array {
  const out = new Uint8Array(4 + 2 * value.length);
  new DataView(out.buffer).setUint32(0, value.length, true);
  for (let i = 0; i < value.length; i += 1) {
    const unit = value.charCodeAt(i);
    out[4 + 2 * i] = unit & 0xff;
    out[5 + 2 * i] = unit >>> 8;
  }
  return out;
}

export function splice(body: Uint8Array, start: number, length: number, replacement: Uint8Array): Uint8Array {
  const out = new Uint8Array(body.length - length + replacement.length);
  out.set(body.subarray(0, start));
  out.set(replacement, start);
  out.set(body.subarray(start + length), start + replacement.length);
  return out;
}
