/**
 * The "rectangular opening cuts nothing" warnings Revit posts for a wall's openings: new warning elements when a
 * cut is removed, and their removal when it becomes active again, with the matching `Global/ElemTable` rows and
 * `Global/Latest` warning registry.
 *
 * Port of RvtIO `src/RvtIO/Writing/WallOpeningWarnings.cs` (MIT, copyright (c) 2026 mahach666; see
 * THIRD-PARTY-NOTICES.md).
 */

import type { PartitionTags } from "../partition-stream.ts";
import * as DocumentIncrementTable from "./document-increment-table.ts";
import * as ElemTableLayout from "./elem-table-layout.ts";
import { decompressPagedGzip, readPagedGzipStream } from "./paged-gzip-stream.ts";
import * as PagedStreamCodec from "./paged-stream-codec.ts";
import * as ParameterWriter from "./parameter-writer.ts";
import type { RvtRoot } from "./root.ts";
import { FormatsSchema, type SchemaDocument } from "./tf-schema.ts";
import { ALL_ITEMS_KEY_PREFIX, WideBlockWalker, type Capture } from "./wide-block-walker.ts";

type Row = ElemTableLayout.ElemTableRow;

const INT_MAX = 2147483647n;
const LONG_MAX = 9223372036854775807n;

export function openingOwners(schema: SchemaDocument, warnings: ReadonlyMap<bigint, Uint8Array>): Map<bigint, bigint> {
  const owners = new Map<bigint, bigint>();
  if (warnings.size === 0)
    return owners;
  const formats = new FormatsSchema(schema);
  const warningTag = tag(formats, "PostedWarningElem");
  const rectWarningTag = tag(formats, "WallRectOpeningWarning");
  const walker = warningWalker(schema);
  for (const [id, body] of warnings) {
    if (!hasTag(body, warningTag))
      continue;
    const walk = walker.run(body, 0, body.length, warningTag);
    const ids = walk.captures.filter((c) => c.atRoot && c.declaringClass === "Element" && c.field === "m_id").map((c) => c.integer);
    const failing = walk.captures.filter((c) => c.declaringClass === "WallRectOpeningWarning" && c.field === "m_elemIds" && c.key.includes("@"))
      .map((c) => c.integer);
    if (walk.exact && walk.queue.length === 1 && walk.queue[0] === rectWarningTag
      && ids.length === 1 && ids[0] === id && failing.length === 1 && failing[0]! > 0n) {
      if (owners.has(id))
        throw new Error("An item with the same key has already been added.");
      owners.set(id, failing[0]!);
    }
  }
  return owners;
}

class Writer {
  private readonly bytes: number[] = [];
  u8(value: number): void {
    this.bytes.push(value & 0xff);
  }
  bool(value: boolean): void {
    this.u8(value ? 1 : 0);
  }
  u16(value: number): void {
    this.u8(value);
    this.u8(value >>> 8);
  }
  i32(value: number): void {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setInt32(0, value, true);
    this.bytes.push(...b);
  }
  u32(value: number): void {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, value, true);
    this.bytes.push(...b);
  }
  i64(value: bigint): void {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigInt64(0, value, true);
    this.bytes.push(...b);
  }
  toArray(): Uint8Array {
    return Uint8Array.from(this.bytes);
  }
}

function encode(write: (writer: Writer) => void): Uint8Array {
  const writer = new Writer();
  write(writer);
  return writer.toArray();
}

function checkedInt(id: bigint): number {
  if (id < -2147483648n || id > INT_MAX)
    throw new RangeError("Arithmetic operation resulted in an overflow.");
  return Number(id);
}

function writeIdTo(writer: Writer, idWidth: number, id: bigint): void {
  if (idWidth === 4)
    writer.i32(checkedInt(id));
  else
    writer.i64(id);
}

function sequenceEqual(a: readonly bigint[], b: readonly bigint[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function rowsEqual(a: readonly Row[], b: readonly Row[]): boolean {
  return a.length === b.length && a.every((r, i) => {
    const o = b[i]!;
    return r.id === o.id && r.originalId === o.originalId && r.creationDate === o.creationDate && r.partitionId === o.partitionId
      && r.owningId === o.owningId && r.lastModificationDate === o.lastModificationDate;
  });
}

function byIdOf(rows: readonly Row[]): Map<bigint, Row> {
  const byId = new Map<bigint, Row>();
  for (const row of rows) {
    if (byId.has(row.id))
      throw new Error("An item with the same key has already been added.");
    byId.set(row.id, row);
  }
  return byId;
}

type Inputs = { table: Uint8Array; rows: Row[]; rowWidth: number; latest: Uint8Array; increments: DocumentIncrementTable.Table };

function readInputs(root: RvtRoot, tableStream: Uint8Array, latestStream: Uint8Array, formats: FormatsSchema): Inputs | null {
  const table = decompressPagedGzip(tableStream);
  if (table === null)
    return null;
  const rows = ElemTableLayout.tryParse(table, formats);
  if (rows === null || rows.length === 0)
    return null;
  const rowWidth = ElemTableLayout.rowLength(formats);
  if (rowWidth === null)
    return null;
  const latest = decompressPagedGzip(latestStream);
  if (latest === null || latest.length < 6)
    return null;
  const incrementBytes = readPagedGzipStream(root, "Global", "DocumentIncrementTable");
  if (incrementBytes === null)
    return null;
  const increments = DocumentIncrementTable.tryParse(incrementBytes, formats).table;
  if (increments === null)
    return null;
  return { table, rows, rowWidth, latest, increments };
}

export function stage(root: RvtRoot, schema: SchemaDocument, idWidth: number, partition: number, wall: bigint,
  openings: readonly bigint[], highestStoredOwner: bigint, pending: ParameterWriter.Pending): void {
  if (openings.length === 0)
    throw layout();
  const tableName = "ElemTable";
  const latestName = "Latest";
  const tableStream = readStored(root, pending, tableName);
  const latestStream = readStored(root, pending, latestName);
  const formats = new FormatsSchema(schema);
  const inputs = readInputs(root, tableStream, latestStream, formats);
  if (inputs === null)
    throw layout();
  const { table, rows, rowWidth, latest, increments } = inputs;

  const byId = byIdOf(rows);
  const host = byId.get(wall);
  const episode = host?.lastModificationDate ?? null;
  if (host === undefined || episode === null || episode < 0
    || host.partitionId !== 0 || DocumentIncrementTable.route(increments, BigInt(episode)) !== partition
    || new Set(openings).size !== openings.length
    || openings.some((opening) => {
      const row = byId.get(opening);
      return row === undefined || row.owningId !== wall || row.partitionId !== 0;
    }))
    throw layout();

  const rowsEnd = checkedInt(BigInt(ElemTableLayout.HEADER_LENGTH) + BigInt(rows.length) * BigInt(rowWidth));
  const { value: lastId, offset: identifierOffset } = readIdentifierCounter(table.subarray(rowsEnd), formats, idWidth);
  const maxId = idWidth === 4 ? INT_MAX : LONG_MAX;
  if (lastId < rows[rows.length - 1]!.id || BigInt.asUintN(64, lastId) < highestStoredOwner || maxId - lastId < BigInt(openings.length))
    throw layout();

  const newRows: Row[] = openings.map((_, i) => {
    const id = lastId + BigInt(i) + 1n;
    return { id, originalId: id, creationDate: episode, partitionId: 0, owningId: -1n, lastModificationDate: episode };
  });

  const walker = warningWalker(schema);
  const { ids: existing, offset: registryOffset } = readRegistry(latest, walker, formats, idWidth);
  if (existing.some((id) => !byId.has(id)))
    throw layout();

  const typeTag = (name: string) => tag(formats, name);
  const writeId = (writer: Writer, id: bigint) => writeIdTo(writer, idWidth, id);

  const serializeWarning = (id: bigint, opening: bigint): Uint8Array[] => {
    const invisibleViewFlags = -32768;
    const warningHeaderFlags = 8202;
    const warningTag = typeTag("PostedWarningElem");
    const rectWarningTag = typeTag("WallRectOpeningWarning");
    const headerTag = typeTag("ElementHeader");
    const header = encode((writer) => {
      writer.u16(headerTag);
      writer.i32(0); // Empty regeneration history.
      for (let i = 0; i < 6; i++) writeId(writer, -1n);
      writer.i32(invisibleViewFlags);
      writer.i32(warningHeaderFlags);
      writer.u16(warningTag);
      writer.i32(0); // No outline.
      writer.u32(0xffffffff);
      writer.u16(typeTag("ElementParents"));
      writer.i32(2);
      writeId(writer, opening);
      writeId(writer, id);
      const parents = formats.get("ElementParents")!;
      for (let i = 0; i < parents.fields.length - 2; i++) writer.i32(0);
      writer.bool(false);
    });
    const element = encode((writer) => {
      writer.u16(warningTag);
      for (let i = 0; i < 8; i++) writer.i32(0); // No parameters or geometry.
      writer.i32(1); // Local document handle.
      writeId(writer, id);
      for (let i = 0; i < 7; i++) writeId(writer, -1n);
      writer.bool(false);
      writer.bool(false);
      writer.bool(false);
      writer.u32(0xffffffff);
      writer.u16(rectWarningTag);
      writer.i32(1);
      writeId(writer, opening);
    });
    const geometry = encode((writer) => writer.u16(typeTag("SerializedDummy")));
    const headerWalk = walker.run(header, 0, header.length, headerTag);
    const elementWalk = walker.run(element, 0, element.length, warningTag);
    if (!headerWalk.exact || !elementWalk.exact || elementWalk.queue.length !== 1 || elementWalk.queue[0] !== rectWarningTag
      || !sequenceEqual(headerWalk.captures.filter((c) => c.field === "m_deletion" && c.key.includes("@")).map((c) => c.integer), [opening, id])
      || !sequenceEqual(elementWalk.captures.filter((c) => c.declaringClass === "Element" && c.field === "m_id").map((c) => c.integer), [id])
      || !sequenceEqual(elementWalk.captures.filter((c) => c.field === "m_elemIds" && c.key.includes("@")).map((c) => c.integer), [opening]))
      throw layout();
    return [header, element, geometry];
  };

  const count = Math.min(newRows.length, openings.length);
  const additions: ParameterWriter.PartitionOwnerAddition[] = [];
  for (let i = 0; i < count; i++)
    additions.push({ partition, owner: BigInt.asUintN(64, newRows[i]!.id), bodies: serializeWarning(newRows[i]!.id, openings[i]!) });
  const expectedIds = [...existing, ...newRows.map((row) => row.id)];
  const newLatest = replaceRegistry(latest, registryOffset, idWidth, existing.length, expectedIds);
  if (!sequenceEqual(readRegistry(newLatest, walker, formats, idWidth).ids, expectedIds))
    throw layout();

  const appended = encode((writer) => {
    for (const row of newRows) {
      // The row places identity first in the narrow layout and history first in the wide layout.
      if (idWidth === 4) writeId(writer, row.id);
      writeId(writer, row.originalId);
      writer.i32(episode);
      writer.i32(episode);
      writer.i32(episode);
      if (idWidth === 8) writeId(writer, row.id);
      if (idWidth === 4) writer.i32(row.partitionId);
      writeId(writer, row.owningId);
      if (idWidth === 8) writer.i32(row.partitionId);
    }
  });
  if (appended.length !== rowWidth * newRows.length)
    throw layout();
  const newTable = ParameterWriter.replaceValue(table, rowsEnd, 0, appended);
  const view = new DataView(newTable.buffer, newTable.byteOffset, newTable.byteLength);
  view.setInt32(2, rows.length + newRows.length, true);
  const counterAt = rowsEnd + appended.length + identifierOffset;
  if (idWidth === 4)
    view.setInt32(counterAt, Number(BigInt.asIntN(32, newRows[newRows.length - 1]!.id)), true);
  else
    view.setBigInt64(counterAt, newRows[newRows.length - 1]!.id, true);
  const checkedRows = ElemTableLayout.tryParse(newTable, formats);
  if (checkedRows === null || !rowsEqual(checkedRows, [...rows, ...newRows]))
    throw layout();

  const encodedTable = PagedStreamCodec.reencode(tableStream, newTable);
  const encodedLatest = PagedStreamCodec.reencode(latestStream, newLatest);
  pending.setMetadata("Global/" + tableName, encodedTable);
  pending.setMetadata("Global/" + latestName, encodedLatest);
  pending.addedProjectOwners.push(...additions);
}

export function stageRemoval(root: RvtRoot, schema: SchemaDocument, tags: PartitionTags, idWidth: number,
  wall: bigint, openings: readonly bigint[], pending: ParameterWriter.Pending): void {
  const formats = new FormatsSchema(schema);
  const tableStream = readStored(root, pending, "ElemTable");
  const latestStream = readStored(root, pending, "Latest");
  const inputs = openings.length === 0 || new Set(openings).size !== openings.length ? null
    : readInputs(root, tableStream, latestStream, formats);
  if (inputs === null)
    throw layout();
  const { table, rows, rowWidth, latest, increments } = inputs;
  const byId = byIdOf(rows);
  if (openings.some((id) => {
    const row = byId.get(id);
    return row === undefined || row.owningId !== wall || row.partitionId !== 0;
  }))
    throw layout();

  const rowsEnd = checkedInt(BigInt(ElemTableLayout.HEADER_LENGTH) + BigInt(rows.length) * BigInt(rowWidth));
  readIdentifierCounter(table.subarray(rowsEnd), formats, idWidth);
  const walker = warningWalker(schema);
  const { ids: existing, offset: registryOffset } = readRegistry(latest, walker, formats, idWidth);
  if (existing.some((id) => !byId.has(id)))
    throw layout();

  const registered = new Set(existing.map((id) => BigInt.asUintN(64, id)));
  type Stored = { partition: number; body: Uint8Array };
  const records = new Map<string, Stored>();
  const recordKey = (owner: bigint, channel: number) => `${owner}:${channel}`;
  ParameterWriter.scanPartitions(root, tags, idWidth, (partition, record) => {
    if (record.block === 0 && registered.has(record.owner)) {
      const key = recordKey(record.owner, record.channel);
      if (records.has(key))
        throw layout();
      records.set(key, { partition, body: record.body.slice() });
    }
  }, pending);
  for (const addition of pending.addedProjectOwners) {
    if (!registered.has(addition.owner))
      continue;
    for (let channel = 101; channel <= 103; channel++) {
      const key = recordKey(addition.owner, channel);
      if (records.has(key))
        throw layout();
      records.set(key, { partition: addition.partition, body: addition.bodies[channel - 101]! });
    }
  }

  const removed = new Map<bigint, { partition: number; owner: bigint }>();
  const warningTag = tag(formats, "PostedWarningElem");
  const rectWarningTag = tag(formats, "WallRectOpeningWarning");
  for (const id of existing) {
    const owner = BigInt.asUintN(64, id);
    const element = records.get(recordKey(owner, 102));
    if (element === undefined || !hasTag(element.body, warningTag))
      throw layout();
    const elementWalk = walker.run(element.body, 0, element.body.length, warningTag);
    if (!elementWalk.exact)
      throw layout();
    if (!elementWalk.queue.includes(rectWarningTag))
      continue;

    const failing = elementWalk.captures.filter((c) => c.declaringClass === "WallRectOpeningWarning"
      && c.key.startsWith(ALL_ITEMS_KEY_PREFIX + "m_elemIds@")).map((c) => c.integer);
    if (failing.every((failed) => !openings.includes(failed)))
      continue;
    const row = byId.get(id)!;
    const episode = row.lastModificationDate;
    const header = records.get(recordKey(owner, 101));
    const geometry = records.get(recordKey(owner, 103));
    if (failing.length !== 1
      || !sequenceEqual(elementWalk.captures.filter((c) => c.atRoot && c.declaringClass === "Element" && c.field === "m_id").map((c) => c.integer), [id])
      || row.owningId !== -1n || row.partitionId !== 0 || episode === null
      || row.originalId !== id || DocumentIncrementTable.route(increments, BigInt(episode)) !== element.partition
      || header === undefined || header.partition !== element.partition
      || geometry === undefined || geometry.partition !== element.partition
      || geometry.body.length !== 2 || !hasTag(geometry.body, tag(formats, "SerializedDummy"))
      || !hasTag(header.body, tag(formats, "ElementHeader")))
      throw layout();
    const opening = failing[0]!;
    const headerWalk = walker.run(header.body, 0, header.body.length, tag(formats, "ElementHeader"));
    if (!headerWalk.exact || !sequenceEqual(headerWalk.captures.filter((c: Capture) => c.declaringClass === "ElementParents"
      && c.key.startsWith(ALL_ITEMS_KEY_PREFIX + "m_deletion@")).map((c) => c.integer), [opening, id])
      || removed.has(opening))
      throw layout();
    removed.set(opening, { partition: element.partition, owner });
  }
  if (removed.size !== openings.length)
    throw layout();
  const removedIds = new Set([...removed.values()].map((item) => BigInt.asIntN(64, item.owner)));
  const keptIds = existing.filter((id) => !removedIds.has(id));
  const newLatest = replaceRegistry(latest, registryOffset, idWidth, existing.length, keptIds);
  if (!sequenceEqual(readRegistry(newLatest, walker, formats, idWidth).ids, keptIds))
    throw layout();

  const newTable = new Uint8Array(table.length - removedIds.size * rowWidth);
  newTable.set(table.subarray(0, ElemTableLayout.HEADER_LENGTH));
  new DataView(newTable.buffer).setInt32(2, rows.length - removedIds.size, true);
  let output = ElemTableLayout.HEADER_LENGTH;
  for (let i = 0; i < rows.length; i++) {
    if (removedIds.has(rows[i]!.id))
      continue;
    const start = ElemTableLayout.HEADER_LENGTH + i * rowWidth;
    newTable.set(table.subarray(start, start + rowWidth), output);
    output += rowWidth;
  }
  // A removed warning's ID remains allocated. Copy the entire table trailer.
  newTable.set(table.subarray(rowsEnd), output);
  const checkedRows = ElemTableLayout.tryParse(newTable, formats);
  if (checkedRows === null || !rowsEqual(checkedRows, rows.filter((row) => !removedIds.has(row.id))))
    throw layout();

  pending.setMetadata("Global/ElemTable", PagedStreamCodec.reencode(tableStream, newTable));
  pending.setMetadata("Global/Latest", PagedStreamCodec.reencode(latestStream, newLatest));
  for (const entry of removed.values()) {
    const before = pending.addedProjectOwners.length;
    const kept = pending.addedProjectOwners.filter((added) => !(added.partition === entry.partition && added.owner === entry.owner));
    if (kept.length === before) {
      pending.removeOwner(entry.partition, entry.owner);
    } else {
      pending.addedProjectOwners.length = 0;
      pending.addedProjectOwners.push(...kept);
    }
  }
}

function readStored(root: RvtRoot, pending: ParameterWriter.Pending, name: string): Uint8Array {
  const staged = pending.getMetadata("Global/" + name);
  if (staged !== undefined)
    return staged;
  const stream = root.tryOpenStream("Global/" + name);
  if (stream === null)
    throw layout();
  return stream;
}

function warningWalker(schema: SchemaDocument): WideBlockWalker {
  return new WideBlockWalker(schema, (type, field) =>
    type.name === "ADocWarnings" || type.name === "WallRectOpeningWarning" || type.name === "ElementParents" || type.name === "Element"
      ? ALL_ITEMS_KEY_PREFIX + field.name : null, []);
}

function readRegistry(body: Uint8Array, walker: WideBlockWalker, formats: FormatsSchema, idWidth: number): { ids: bigint[]; offset: number } {
  const documentTag = tag(formats, "ADocument");
  if (!hasTag(body, documentTag))
    throw layout();
  // Global/Latest ends with a four-byte trailer outside the object archive.
  const walk = walker.run(body, 0, body.length - 4, documentTag);
  const lists = walk.captures.filter((c) => c.key === ALL_ITEMS_KEY_PREFIX + "m_warningIds#");
  if (!walk.exact || walk.queue.filter((t) => t === tag(formats, "ADocWarnings")).length !== 1 || lists.length !== 1)
    throw layout();

  const list = lists[0]!;
  const offset = list.valueOffset;
  const first = offset + 4;
  const items = walk.captures.filter((c) => c.field === "m_warningIds" && c.key.includes("@"));
  if (list.integer !== BigInt(items.length) || offset < 2
    || items.some((item, i) => item.valueOffset !== first + i * idWidth || item.integer <= 0n)
    || new Set(items.map((item) => item.integer)).size !== items.length)
    throw layout();
  return { ids: items.map((item) => item.integer), offset };
}

function replaceRegistry(body: Uint8Array, offset: number, idWidth: number, oldCount: number, ids: readonly bigint[]): Uint8Array {
  const registry = encode((writer) => {
    writer.i32(ids.length);
    for (const id of ids)
      writeIdTo(writer, idWidth, id);
  });
  return ParameterWriter.replaceValue(body, offset, 4 + idWidth * oldCount, registry);
}

function readIdentifierCounter(tail: Uint8Array, formats: FormatsSchema, idWidth: number): { value: bigint; offset: number } {
  const offset = idWidth === 4 ? 11 : 12;
  const source = formats.get("IdentifierSource");
  const identifier = source !== null && source.fields.length === 1 ? source.fields[0]! : null;
  const view = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
  if (identifier === null || identifier.name !== "m_last" || identifier.type !== 14 || identifier.mods !== 0
    || identifier.ref !== tag(formats, "Identifier")
    || tail.length !== offset + idWidth + 4
    || view.getUint32(0, true) !== 0
    || view.getUint32(4, true) !== 0xffffffff
    || view.getUint16(8, true) !== tag(formats, "IdentifierSource")
    || tail.subarray(10, offset).some((b) => b !== 0)
    || tail.subarray(offset + idWidth).some((b) => b !== 0))
    throw layout();
  return { value: idWidth === 4 ? BigInt(view.getInt32(offset, true)) : view.getBigInt64(offset, true), offset };
}

function hasTag(body: Uint8Array, value: number): boolean {
  return body.length >= 2 && (body[0]! | (body[1]! << 8)) === value;
}

function tag(formats: FormatsSchema, name: string): number {
  const id = formats.idOf(name);
  if (id === null || id <= 0 || id > 0xffff)
    throw layout();
  return id;
}

function layout(): Error {
  return ParameterWriter.unverified("The wall opening warning layout could not be verified.");
}
