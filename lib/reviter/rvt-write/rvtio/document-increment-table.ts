/**
 * Global/DocumentIncrementTable, decoded by the file's own schema, and the routing of a modification episode to
 * the save increment (partition stream) that holds it.
 *
 * Port of RvtIO `src/RvtIO/Parsing/DocumentIncrementTable.cs` (MIT, copyright (c) 2026 mahach666; see
 * THIRD-PARTY-NOTICES.md). Every shape violation yields null: nothing is guessed. The decoder is bounded by a node
 * budget (the stream length).
 */

import type { FormatsClassDef, FormatsField, FormatsSchema } from "./tf-schema.ts";

export type Version = { readonly causedBy: bigint; readonly totalElements: bigint };

export type Increment = {
  readonly greatest: bigint;
  readonly totalEpisodes: bigint;
  readonly totalElements: bigint;
  readonly versions: readonly Version[];
};

export function sameRouting(a: Increment, b: Increment): boolean {
  return a.greatest === b.greatest && a.totalEpisodes === b.totalEpisodes && a.totalElements === b.totalElements
    && a.versions.length === b.versions.length
    && a.versions.every((v, i) => v.causedBy === b.versions[i]!.causedBy && v.totalElements === b.versions[i]!.totalElements);
}

export type Table = {
  readonly increments: readonly Increment[];
  readonly local: readonly Increment[];
  readonly permutation: readonly (readonly [bigint, bigint])[];
};

class FormatError extends Error {}

type Value = boolean | bigint | string | Value[] | Map<string, Value>;

class Reader {
  position = 2;
  private nodes: number;
  private readonly data: Uint8Array;
  private readonly view: DataView;
  private readonly schema: FormatsSchema;

  constructor(data: Uint8Array, schema: FormatsSchema) {
    this.data = data;
    this.view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    this.schema = schema;
    // Every decoded class instance costs one node; a real table spends at least one byte per node.
    this.nodes = data.length;
  }

  private need(count: number): void {
    if (count < 0 || this.position + count > this.data.length)
      throw new FormatError("increment table truncated");
  }

  readClass(def: FormatsClassDef, depth: number): Map<string, Value> {
    if (depth > 8 || def.base !== 0)
      throw new FormatError(`unsupported class ${def.name}`);
    if (--this.nodes < 0)
      throw new FormatError("node budget exceeded");
    const values = new Map<string, Value>();
    for (const field of def.fields)
      values.set(field.name, this.field(field, depth));
    return values;
  }

  private field(field: FormatsField, depth: number): Value {
    const storage = field.mods >> 4;
    if (storage === 5) {
      const element = field.ref === null ? undefined : this.schema.classes.get(field.ref);
      if (element === undefined)
        throw new FormatError(`container ${field.name}`);
      this.need(4);
      const count = this.view.getUint32(this.position, true);
      this.position += 4;
      if (count > this.nodes)
        throw new FormatError("container count");
      const list: Value[] = [];
      for (let i = 0; i < count; i++)
        list.push(this.readClass(element, depth + 1));
      return list;
    }
    if (storage === 6 && field.type === 8 && (field.mods & 0x0f) === 0) {
      this.need(4);
      const chars = this.view.getUint32(this.position, true);
      this.position += 4;
      this.need(2 * chars);
      const text = new TextDecoder("utf-16le").decode(this.data.subarray(this.position, this.position + 2 * chars));
      this.position += 2 * chars;
      return text;
    }
    if (storage !== 0)
      throw new FormatError(`field ${field.name} storage ${storage}`);
    switch (field.type) {
      case 1:
        this.need(1);
        return this.data[this.position++] !== 0;
      case 4: {
        this.need(4);
        const v = this.view.getInt32(this.position, true);
        this.position += 4;
        return BigInt(v);
      }
      case 5: {
        this.need(4);
        const v = this.view.getUint32(this.position, true);
        this.position += 4;
        return BigInt(v);
      }
      case 0x0b: {
        this.need(8);
        const v = this.view.getBigInt64(this.position, true);
        this.position += 8;
        return v;
      }
      case 0x0e: {
        const inner = field.ref === null ? undefined : this.schema.classes.get(field.ref);
        if ((field.mods & 0x0f) === 0 && inner !== undefined)
          return this.readClass(inner, depth + 1);
        break;
      }
    }
    throw new FormatError(`field ${field.name} type ${field.type.toString(16).toUpperCase().padStart(2, "0")}`);
  }
}

class LookupError extends Error {}

function at(map: Value | undefined, key: string): Value {
  if (!(map instanceof Map))
    throw new LookupError("Specified cast is not valid.");
  const value = map.get(key);
  if (value === undefined)
    throw new LookupError(`The given key '${key}' was not present in the dictionary.`);
  return value;
}

function long(value: Value): bigint {
  if (typeof value !== "bigint")
    throw new LookupError("Specified cast is not valid.");
  return value;
}

function list(value: Value): Value[] {
  if (!Array.isArray(value))
    throw new LookupError("Specified cast is not valid.");
  return value;
}

function rows(value: Value): Increment[] {
  return list(value).map((row) => ({
    greatest: long(at(at(row, "m_greatest"), "m_id")),
    totalEpisodes: long(at(row, "m_totalEpisodes")),
    totalElements: long(at(row, "m_totalElements")),
    versions: list(at(row, "m_incrementVersions")).map((v) => ({
      causedBy: long(at(v, "m_causedByIncrementNumber")), totalElements: long(at(v, "m_totalElements")),
    })),
  }));
}

/**
 * The table of a decoded Global/DocumentIncrementTable stream, or null unless the stream is exactly this schema's
 * DocumentIncrementTable (class id first, every field consumed, only zero padding after). `failure` names the
 * violated expectation.
 */
export function tryParse(data: Uint8Array, schema: FormatsSchema, allowUnpairedHistory = false): { table: Table | null; failure: string | null } {
  const def = schema.get("DocumentIncrementTable");
  if (def === null)
    return { table: null, failure: "no DocumentIncrementTable class" };
  if (data.length < 2 || (data[0]! | (data[1]! << 8)) !== def.id)
    return { table: null, failure: "class id" };
  try {
    const reader = new Reader(data, schema);
    const root = reader.readClass(def, 0);
    if (data.subarray(reader.position).some((b) => b !== 0))
      return { table: null, failure: "trailing bytes" };
    const increments = rows(at(root, "m_increments"));
    const local = rows(at(root, "m_localIncrements"));
    if (!allowUnpairedHistory && increments.length !== local.length)
      return { table: null, failure: "global/local row count" };
    const permutation = list(at(root, "m_permutation"))
      .map((p) => [long(at(at(p, "first"), "m_id")), long(at(p, "second"))] as const);
    return { table: { increments, local, permutation }, failure: null };
  } catch (exception) {
    if (exception instanceof FormatError || exception instanceof LookupError)
      return { table: null, failure: exception.message };
    throw exception;
  }
}

/**
 * The increment (= partition stream ordinal) a modification episode routes to, or null when the episode lies outside
 * every increment, the version history of the increment it lands on is not chronological, or an empty increment has
 * no later increment to redirect to.
 */
export function route(table: Table, episode: bigint): number | null {
  const increments = table.increments;
  let index = -1;
  for (let i = 0; i < increments.length && index < 0; i++)
    if (increments[i]!.greatest >= episode)
      index = i;
  // A redirect always points to a later increment, so the walk ends after at most increments.length steps.
  while (index >= 0 && index < increments.length) {
    const row = increments[index]!;
    const versions = row.versions;
    let chronological = true;
    for (let i = 0; i + 1 < versions.length; i++)
      if (!(versions[i]!.causedBy < versions[i + 1]!.causedBy && versions[i]!.totalElements >= versions[i + 1]!.totalElements))
        chronological = false;
    if (!chronological || versions.some((v) => v.causedBy < -1n))
      return null;
    const last = versions.length > 0 ? versions[versions.length - 1]! : null;
    if (last !== null && last.totalElements !== row.totalElements)
      return null;
    if (row.totalElements > 0n)
      return index;
    if (last === null || last.causedBy <= BigInt(index) || last.causedBy >= BigInt(increments.length))
      return null;
    index = Number(last.causedBy);
  }
  return null;
}
