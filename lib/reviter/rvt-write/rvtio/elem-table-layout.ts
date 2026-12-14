/**
 * `Global/ElemTable` laid out by the file's own schema. Ports
 * `src/RvtIO/Parsing/ElemTableLayout.cs` (MIT, copyright (c) 2026 mahach666;
 * see THIRD-PARTY-NOTICES.md). The decoded stream is
 * `[u16 ElemTable class id][u32 m_elemArr count][count ElemRec rows][rest]`; a
 * row is its fields in declared order down to the leaf integers (type 0x04 is 4
 * bytes, 0x0B is 8). Element ids strictly increase.
 */

import { SchemaRelease, type FormatsClassDef, type FormatsField, type FormatsSchema } from "./tf-schema.ts";

export type ElemTableRow = {
  id: bigint;
  originalId: bigint;
  creationDate: number;
  partitionId: number;
  owningId: bigint;
  lastModificationDate: number | null;
};

export const HEADER_LENGTH = 6;

export function rowLength(schema: FormatsSchema): number | null {
  const rec = schema.get("ElemRec");
  if (!rec) return null;
  const width = classWidth(schema, rec, 0);
  return width !== null && agrees(SchemaRelease.rowLength(schema.release), width) ? width : null;
}

export function idWidth(schema: FormatsSchema): number | null {
  const identifier = schema.get("Identifier");
  if (!identifier || identifier.fields.length !== 1) return null;
  const width = leafWidth(identifier.fields[0]!.type);
  return width !== null && agrees(SchemaRelease.idWidth(schema.release), width) ? width : null;
}

export function trySetLegacyOwner(row: Uint8Array, schema: FormatsSchema, owner: bigint): boolean {
  const record = schema.get("ElemRec");
  if (idWidth(schema) !== 4 || rowLength(schema) !== row.length || !record) return false;
  const at = offset(schema, record, ["m_OwningElementId"]);
  if (at === null) return false;
  new DataView(row.buffer, row.byteOffset, row.byteLength).setInt32(at, Number(BigInt.asIntN(32, owner)), true);
  return true;
}

function agrees(releaseWidth: number | null, declared: number): boolean {
  return releaseWidth === null || releaseWidth === declared;
}

/** The rows of a decoded `Global/ElemTable`, or null unless it is this schema's table with strictly increasing ids. */
export function tryParse(data: Uint8Array, schema: FormatsSchema): ElemTableRow[] | null {
  const table = schema.get("ElemTable");
  const rec = schema.get("ElemRec");
  const array = table?.fields[0];
  if (!table || !array || array.name !== "m_elemArr" || !rec || array.ref !== rec.id || data.length < HEADER_LENGTH) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (view.getUint16(0, true) !== table.id) return null;
  const length = rowLength(schema);
  if (length === null) return null;
  const count = view.getUint32(2, true);
  if (HEADER_LENGTH + count * length > data.length) return null;
  const id = offset(schema, rec, ["m_id"]);
  const original = offset(schema, rec, ["m_history", "m_originalElementId"]);
  const created = offset(schema, rec, ["m_history", "m_creationDate"]);
  const modified = offset(schema, rec, ["m_history", "m_lastModificationDate"]);
  const partition = offset(schema, rec, ["m_partitionId"]);
  const owner = offset(schema, rec, ["m_OwningElementId"]);
  if (id === null || original === null || created === null || partition === null || owner === null) return null;
  const width = idWidth(schema)!;
  const originalClass = schema.get("OriginalElementId");
  if (!originalClass || classWidth(schema, originalClass, 0) !== width) return null;
  const read = (at: number): bigint => (width === 8 ? view.getBigInt64(at, true) : BigInt(view.getInt32(at, true)));
  const rows: ElemTableRow[] = [];
  let previous = -1n;
  for (let i = 0; i < count; i += 1) {
    const at = HEADER_LENGTH + i * length;
    const rowId = read(at + id);
    if (rowId <= previous) return null;
    previous = rowId;
    rows.push({
      id: rowId,
      originalId: read(at + original),
      creationDate: view.getInt32(at + created, true),
      partitionId: view.getInt32(at + partition, true),
      owningId: read(at + owner),
      lastModificationDate: modified === null ? null : view.getInt32(at + modified, true),
    });
  }
  return rows;
}

function leafWidth(type: number): number | null {
  return type === 0x04 ? 4 : type === 0x0b ? 8 : null;
}

function classWidth(schema: FormatsSchema, def: FormatsClassDef, depth: number): number | null {
  if (depth > 8) return null;
  let total = 0;
  for (const field of def.fields) {
    const width = fieldWidth(schema, field, depth);
    if (width === null) return null;
    total += width;
  }
  return total;
}

/** Byte offset inside a row of the leaf reached by `path`, or null. */
export function offset(schema: FormatsSchema, def: FormatsClassDef, path: string[]): number | null {
  let at = 0;
  for (let step = 0; step < path.length; step += 1) {
    let found: number | null = null;
    for (const field of def.fields) {
      if (field.name === path[step]) {
        found = at;
        break;
      }
      const width = fieldWidth(schema, field, 0);
      if (width === null) return null;
      at += width;
    }
    if (found === null) return null;
    const current = def.fields.find((f) => f.name === path[step])!;
    if (step + 1 < path.length) {
      const next = current.ref !== null ? schema.classes.get(current.ref) : undefined;
      if (!next) return null;
      def = next;
    }
  }
  return at;
}

function fieldWidth(schema: FormatsSchema, field: FormatsField, depth: number): number | null {
  if (field.type === 0x0e && (field.mods & 0x0f) !== 0 && field.ref === null) return 0;
  if (field.type === 0x0e && field.mods === 0 && field.ref !== null) {
    const inner = schema.classes.get(field.ref);
    if (inner) return classWidth(schema, inner, depth + 1);
  }
  return leafWidth(field.type);
}
