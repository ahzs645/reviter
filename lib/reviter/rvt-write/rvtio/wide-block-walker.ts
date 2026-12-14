/**
 * Field walk of an element record, driven only by the class schema the file
 * carries (`Formats/Latest`), by class and field name. Ports
 * `src/RvtIO/Parsing/WideBlockWalker.cs` and `WideBlockWalker.EntityValues.cs`
 * (MIT, copyright (c) 2026 mahach666; see THIRD-PARTY-NOTICES.md).
 *
 * A record body is the class id (u16) followed by the fields of the class
 * chain, base class first, in schema order (the "root" fields), then one object
 * per pointer the root and every object queued, in queue order. Field grammar:
 *   container (mods high nibble): 0 single, 1 fixed array of `fixed` items,
 *     5 u32 count (0xFFFFFFFF = empty) and items, 6 text
 *   scalar by type: 1,2 = 1 byte; 3 = 2; 4,5,6 = 4; 7,11 = 8; 10 = 2 (class tag);
 *     8 = u32 length and UTF-16 text; 9 = 16 (GUID); 13 = `args[0].fixed` items;
 *     14 by the low mods nibble: 3 back reference u32; 1, 2, 4 owned pointer
 *     (u32 handle, and when it is not 0 a u16 class tag, the object queued);
 *     0 with a class reference: the class's fields inline (an ElementId is
 *     Identifier.m_id or m_id64); 0 without: u32 handle, and when it is
 *     0xFFFFFFFF a u16 class tag (queued).
 * The walk is exact when the position after the last queued object is the end
 * of the payload.
 *
 * Not ported: the public extensible-storage entity values (`EntityFields`,
 * `OwnPublicEntities`), the `ElementIdMap` and the large numeric array check
 * (`ValidateLargeNumericArrays`), which RvtIO's readers use and its writers do
 * not. Integers are bigint; a GUID in a record is its 32 lowercase hex digits
 * in stored byte order.
 */

import { schemaField, type SchemaClass, type SchemaDocument, type SchemaField } from "./tf-schema.ts";

export const CaptureKind = { Integer: "Integer", Real: "Real", Text: "Text", PointerClass: "PointerClass" } as const;
export type CaptureKind = (typeof CaptureKind)[keyof typeof CaptureKind];

export type Capture = {
  key: string;
  kind: CaptureKind;
  integer: bigint;
  real: number;
  text: string | null;
  atRoot: boolean;
  queueIndex: number;
  declaringClass: string;
  field: string;
  valueOffset: number;
  queuePosition: number;
  targetQueueIndex: number | null;
  isElementId: boolean;
};

/** RvtIO's `Capture.Offset`. */
export function captureOffset(capture: Capture): number {
  return capture.kind !== CaptureKind.PointerClass
    ? capture.valueOffset
    : capture.targetQueueIndex !== null
      ? capture.valueOffset + 4
      : -1;
}

export type ArchiveReference = { offset: number; ownerQueueIndex: number; handle: number; queuedObject: number | null };
export type ArchiveKey = { offset: number; key: number; owned: boolean };
export type RecordValues = Map<string, unknown>;
export type WalkRecord = { classId: number; queueIndex: number; values: RecordValues };

export class Walk {
  rootRead = false;
  exact = false;
  error: string | null = null;
  position = 0;
  readonly queue: number[] = [];
  archiveKeys: ArchiveKey[] | null = null;
  readonly captures: Capture[] = [];
  archiveReferences: ArchiveReference[] | null = null;
  rootPointers: Map<string, number> | null = null;
  readonly queueStart: number[] = [];
  readonly records: WalkRecord[] = [];
  readonly queueEnd: number[] = [];
  readonly queueCountAtStart: number[] = [];
  emptyEntityAt = -1;
  stopField: string | null = null;
  stopQueueIndex = -1;
  stopClass: string | null = null;

  /** RvtIO's `BeforeEntityBlobs`. */
  beforeEntityBlobs(): Walk | null {
    if (!this.rootRead || this.error === null || this.emptyEntityAt < 0 || this.emptyEntityAt >= this.queueCountAtStart.length) return null;
    const bound = this.queueCountAtStart[this.emptyEntityAt]!;
    if (this.queueStart.length - 1 < bound || this.queueEnd.length < bound) return null;
    const cut = new Walk();
    cut.rootRead = true;
    cut.position = this.position;
    cut.emptyEntityAt = this.emptyEntityAt;
    cut.queue.push(...this.queue.slice(0, bound));
    cut.queueStart.push(...this.queueStart.slice(0, bound));
    cut.queueEnd.push(...this.queueEnd.slice(0, bound));
    cut.queueCountAtStart.push(...this.queueCountAtStart.slice(0, bound));
    cut.captures.push(...this.captures.filter((c) => c.queueIndex < bound));
    cut.records.push(...this.records.filter((r) => r.queueIndex < bound));
    return cut;
  }
}

/** Key of a record that names the root field ("Declaring.field") it was read inline from. */
export const ROOT_FIELD_KEY = "@rootField";
/** The capture key prefix of a counted array whose every item is captured (as key@index). */
export const ALL_ITEMS_KEY_PREFIX = "all:";
export const ITERATED_ITEM_LIMIT = 5_000_000;

class Fail extends Error {}

type StoredField = { declaring: SchemaClass; field: SchemaField; qualifiedName: string; key: string | null | undefined };

class Context {
  readonly d: Uint8Array;
  readonly view: DataView;
  pos: number;
  readonly end: number;
  readonly walk: Walk;
  atRoot = true;
  queueIndex = -1;
  rootField: string | null = null;
  declaring: SchemaClass | null = null;
  field: SchemaField | null = null;
  steps = 0;
  constructor(d: Uint8Array, pos: number, end: number, walk: Walk) {
    this.d = d;
    this.view = new DataView(d.buffer, d.byteOffset, d.byteLength);
    this.pos = pos;
    this.end = end;
    this.walk = walk;
  }
}

const UTF16 = new TextDecoder("utf-16le");

function take(c: Context, n: number): number {
  if (n < 0 || c.pos + n > c.end) throw new Fail("end of payload");
  const p = c.pos;
  c.pos += n;
  return p;
}

function u32(c: Context): number {
  return c.view.getUint32(take(c, 4), true);
}

function hex(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += b.toString(16).padStart(2, "0");
  return s;
}

/** .NET `new Guid(bytes).ToString()`: the first three groups little-endian. */
export function guidString(b: Uint8Array): string {
  const h = (i: number) => b[i]!.toString(16).padStart(2, "0");
  return (
    h(3) + h(2) + h(1) + h(0) + "-" + h(5) + h(4) + "-" + h(7) + h(6) + "-" + h(8) + h(9) + "-" +
    h(10) + h(11) + h(12) + h(13) + h(14) + h(15)
  );
}

export type RunOptions = {
  tailValid?: (walk: Walk, first: number) => boolean;
  rootOnly?: boolean;
  captureArchiveKeys?: boolean;
  traceArchiveReferences?: boolean;
};

export type KeyOf = (declaring: SchemaClass, field: SchemaField) => string | null;

export class WideBlockWalker {
  private readonly classes = new Map<number, SchemaClass>();
  private readonly chains = new Map<number, StoredField[]>();
  private readonly keyOfFn: KeyOf;
  private readonly recordClasses = new Set<number>();
  private readonly keys = new Map<string, string | null>();
  private readonly identifierClasses = new Set<number>();
  private readonly idWidth: 4 | 8;
  private readonly captureRootPointers: boolean;
  private readonly entityBlob: SchemaClass;
  private entityLayoutOf: Map<string, number> | null = null;
  private entityLayouts: (SchemaField[] | null)[] = [];
  private passUnknownEntities = false;
  stepBudget = Number.MAX_SAFE_INTEGER;

  constructor(schema: SchemaDocument, keyOf: KeyOf, recordClassNames: Iterable<string>, captureRootPointers = false) {
    for (const entry of schema.classes) if (!this.classes.has(entry.id)) this.classes.set(entry.id, entry);
    this.keyOfFn = keyOf;
    this.captureRootPointers = captureRootPointers;
    const names = new Set(recordClassNames);
    for (const entry of this.classes.values()) {
      if (names.has(entry.name)) this.recordClasses.add(entry.id);
      if (entry.name === "ElementId") this.identifierClasses.add(entry.id);
    }
    const identifier = [...this.classes.values()].find((c) => c.name === "Identifier");
    const idField = identifier?.fields.length === 1 ? identifier.fields[0]! : null;
    this.idWidth = idField && (idField.type === 4 || idField.type === 11) ? (idField.type === 4 ? 4 : 8) : 8;
    this.entityBlob = [...this.classes.values()].find((c) => c.name === "ESBlob") ?? {
      id: -1, name: "ESBlob", base: 0, version: 0, fields: [], guids: [],
    };
  }

  /** RvtIO's `UseEntitySchemas` (without the public entity names). */
  useEntitySchemas(schemas: Map<string, SchemaField[] | null>, passUnknown = false): void {
    this.passUnknownEntities = passUnknown;
    this.entityLayouts = [...schemas.values()];
    this.entityLayoutOf = new Map([...schemas.keys()].map((guid, index) => [guid, index]));
  }

  /** The class of a queue entry; an extensible storage entity's values (a negative entry) are an ESBlob. */
  class(id: number): SchemaClass | undefined {
    return id < 0 ? this.entityBlob : this.classes.get(id);
  }

  private chain(classId: number): StoredField[] {
    const cached = this.chains.get(classId);
    if (cached) return cached;
    const order: SchemaClass[] = [];
    let id = classId;
    for (let guard = 0; id !== 0 && guard < 64; guard += 1) {
      const c = this.classes.get(id);
      if (!c) throw new Fail(`class ${id} has no schema`);
      order.push(c);
      id = c.base;
    }
    order.reverse();
    const fields = order.flatMap((c) =>
      c.fields.filter((f) => f.stored).map((f) => ({ declaring: c, field: f, qualifiedName: `${c.name}.${f.name}`, key: undefined })),
    );
    this.chains.set(classId, fields);
    return fields;
  }

  private storedKey(field: StoredField): string | null {
    if (field.key === undefined) field.key = this.keyOf(field.declaring, field.field);
    return field.key;
  }

  /** True when the class derives from (or is) the named class. */
  isA(classId: number, baseName: string): boolean {
    for (let guard = 0; classId !== 0 && guard < 64; guard += 1) {
      const c = this.classes.get(classId);
      if (!c) return false;
      if (c.name === baseName) return true;
      classId = c.base;
    }
    return false;
  }

  /** Walks the payload `[offset, offset + size)` of a record of class `classId`. */
  run(data: Uint8Array, offset: number, size: number, classId: number, options: RunOptions = {}): Walk {
    const walk = new Walk();
    walk.archiveKeys = options.captureArchiveKeys ? [] : null;
    walk.archiveReferences = options.traceArchiveReferences ? [] : null;
    const ctx = new Context(data, offset + 2, offset + size, walk);
    const failedAt = { value: -1 };
    try {
      for (const field of this.chain(classId)) {
        ctx.rootField = field.qualifiedName;
        this.readField(ctx, field.declaring, field.field, this.storedKey(field), 0, null);
      }
      walk.rootRead = true;
      if (!options.rootOnly) {
        ctx.atRoot = false;
        this.runQueue(ctx, 0, failedAt);
        walk.exact = ctx.pos === ctx.end;
      }
    } catch (error) {
      if (!(error instanceof Fail)) throw error;
      walk.error = error.message;
      walk.stopField = ctx.field === null ? null : `${ctx.declaring!.name}.${ctx.field.name}`;
      walk.stopQueueIndex = ctx.queueIndex;
      walk.stopClass = this.class(ctx.queueIndex < 0 ? classId : walk.queue[ctx.queueIndex]!)?.name ?? null;
      if (options.tailValid && walk.rootRead && failedAt.value >= 0 && this.resume(ctx, failedAt.value, options.tailValid)) {
        walk.error = walk.stopField = walk.stopClass = null;
        walk.stopQueueIndex = -1;
      }
    }
    walk.position = ctx.pos;
    return walk;
  }

  private runQueue(ctx: Context, from: number, failedAt: { value: number }): void {
    const walk = ctx.walk;
    for (let qi = from; qi < walk.queue.length; qi += 1) {
      failedAt.value = qi;
      ctx.queueIndex = qi;
      ctx.declaring = null;
      ctx.field = null;
      walk.queueStart.push(ctx.pos);
      walk.queueCountAtStart.push(walk.queue.length);
      this.readObject(ctx, walk.queue[qi]!, 1);
      walk.queueEnd.push(walk.queue.length);
    }
    failedAt.value = -1;
  }

  private resume(ctx: Context, failed: number, tailValid: (walk: Walk, first: number) => boolean): boolean {
    const walk = ctx.walk;
    const first = failed + 1;
    if (first >= walk.queue.length) return false;
    const failPos = ctx.pos;
    const queue = walk.queue.length;
    const captures = walk.captures.length;
    const records = walk.records.length;
    const starts = walk.queueStart.length;
    const ends = walk.queueEnd.length;
    const counts = walk.queueCountAtStart.length;
    const keys = walk.archiveKeys?.length ?? 0;
    const references = walk.archiveReferences?.length ?? 0;
    const rollback = () => {
      walk.queue.length = queue;
      walk.captures.length = captures;
      walk.records.length = records;
      walk.queueStart.length = starts;
      walk.queueEnd.length = ends;
      walk.queueCountAtStart.length = counts;
      if (walk.archiveKeys) walk.archiveKeys.length = keys;
      if (walk.archiveReferences) walk.archiveReferences.length = references;
    };
    const tryAt = (position: number): boolean => {
      ctx.pos = position;
      try {
        walk.queueEnd.push(queue);
        this.runQueue(ctx, first, { value: -1 });
        return ctx.pos <= ctx.end && tailValid(walk, first);
      } catch (error) {
        if (error instanceof Fail) return false;
        throw error;
      }
    };
    const found: number[] = [];
    for (let position = failPos; position < ctx.end && position - failPos < 1 << 16 && found.length < 2; position += 1) {
      const ok = tryAt(position);
      rollback();
      if (ok) found.push(position);
    }
    if (found.length !== 1) {
      ctx.pos = failPos;
      return false;
    }
    tryAt(found[0]!);
    return true;
  }

  private readObject(c: Context, classId: number, depth: number): void {
    if (depth > 40) throw new Fail("depth");
    if (++c.steps > this.stepBudget) throw new Fail("step budget");
    if (classId < 0) {
      this.readEntityPayload(c, classId, depth);
      return;
    }
    const record: RecordValues | null = this.recordClasses.has(classId) ? new Map() : null;
    if (record !== null && c.atRoot) record.set(ROOT_FIELD_KEY, c.rootField);
    for (const field of this.chain(classId)) this.readField(c, field.declaring, field.field, this.storedKey(field), depth, record);
    if (record !== null) c.walk.records.push({ classId, queueIndex: c.queueIndex, values: record });
  }

  private readEntityPayload(c: Context, queued: number, depth: number): void {
    for (const field of this.entityLayouts[-1 - queued]!) this.readField(c, this.entityBlob, field, this.keyOf(this.entityBlob, field), depth, null);
  }

  private queueEntityPayload(c: Context, handle: number): boolean {
    if (handle === 0) return true;
    if (this.passUnknownEntities) {
      const known = handle === 0xffffffff && c.pos + 16 <= c.end ? this.entityLayoutOf!.get(hex(c.d.subarray(c.pos, c.pos + 16))) : undefined;
      if (known === undefined || this.entityLayouts[known] === null) return false;
    }
    if (handle !== 0xffffffff) throw new Fail("entity handle");
    const at = take(c, 16);
    const layout = this.entityLayoutOf!.get(hex(c.d.subarray(at, at + 16)));
    if (layout === undefined) throw new Fail("entity schema not stored");
    if (this.entityLayouts[layout] === null) throw new Fail("entity field type");
    if (c.walk.queue.length >= 1_000_000) throw new Fail("queue");
    c.walk.queue.push(-1 - layout);
    if (c.walk.emptyEntityAt < 0) c.walk.emptyEntityAt = c.queueIndex;
    return true;
  }

  private capture(
    c: Context,
    key: string,
    kind: CaptureKind,
    integer: bigint,
    real: number,
    text: string | null,
    atRoot: boolean,
    declaring: SchemaClass,
    field: SchemaField,
    valueOffset = -1,
    queuePosition = -1,
    targetQueueIndex: number | null = null,
    isElementId = false,
  ): void {
    c.walk.captures.push({
      key, kind, integer, real, text, atRoot, queueIndex: c.queueIndex, declaringClass: declaring.name, field: field.name,
      valueOffset, queuePosition, targetQueueIndex, isElementId,
    });
  }

  private readField(c: Context, declaring: SchemaClass, f: SchemaField, key: string | null, depth: number, record: RecordValues | null): void {
    const hi = f.mods >> 4;
    c.declaring = declaring;
    c.field = f;
    if (hi === 6) {
      this.scalar(c, declaring, f, key, depth, record);
      return;
    }
    if (hi === 1) {
      const n = f.fixed ?? 0;
      for (let i = 0; i < n; i += 1) this.scalar(c, declaring, f, key === null ? null : `${key}@${i}`, depth, record);
      return;
    }
    if (hi === 5) {
      const countAt = c.pos;
      let n = u32(c);
      if (n === 0xffffffff) n = 0;
      if (n > ITERATED_ITEM_LIMIT) throw new Fail(`count ${n} at ${declaring.name}.${f.name}`);
      const atRoot = c.atRoot && depth === 0;
      if (key !== null) this.capture(c, `${key}#`, CaptureKind.Integer, BigInt(n), 0, null, atRoot, declaring, f, countAt);
      if (key !== null && n === 0 && declaring.name === "Family" && f.name === "m_refTypeIds") {
        this.capture(c, `${key}@0`, CaptureKind.Integer, 0n, 0, null, atRoot, declaring, f);
      }
      if ((f.type === 1 || f.type === 2) && (f.mods & 15) === 0) {
        const at = take(c, n);
        if (key !== null && key.startsWith(ALL_ITEMS_KEY_PREFIX)) {
          for (let i = 0; i < n; i += 1) this.capture(c, `${key}@${i}`, CaptureKind.Integer, BigInt(c.d[at + i]!), 0, null, atRoot, declaring, f);
        }
        return;
      }
      const all = key !== null && key.startsWith(ALL_ITEMS_KEY_PREFIX);
      for (let i = 0; i < n; i += 1) this.scalar(c, declaring, f, key !== null && (i === 0 || all) ? `${key}@${i}` : null, depth, record);
      return;
    }
    this.scalar(c, declaring, f, key, depth, record);
  }

  keyOf(declaring: SchemaClass, f: SchemaField): string | null {
    const cacheKey = `${declaring.id}\u0000${f.name}`;
    let value = this.keys.get(cacheKey);
    if (value === undefined) {
      value = this.keyOfFn(declaring, f);
      this.keys.set(cacheKey, value);
    }
    return value;
  }

  private scalar(c: Context, declaring: SchemaClass, f: SchemaField, key: string | null, depth: number, record: RecordValues | null): void {
    if (++c.steps > this.stepBudget) throw new Fail("step budget");
    const atRoot = c.atRoot && depth === 0;
    const note = (kind: CaptureKind, i: bigint, d: number, s: string | null, valueOffset = -1) => {
      if (key !== null) this.capture(c, key, kind, i, d, s, atRoot, declaring, f, valueOffset);
    };
    switch (f.type) {
      case 1:
      case 2: {
        const p = take(c, 1);
        note(CaptureKind.Integer, BigInt(c.d[p]!), 0, null, p);
        record?.set(f.name, BigInt(c.d[p]!));
        return;
      }
      case 3: {
        const p = take(c, 2);
        const v = c.view.getInt16(p, true);
        note(CaptureKind.Integer, BigInt(v), 0, null);
        record?.set(f.name, BigInt(v));
        return;
      }
      case 4:
      case 5: {
        const p = take(c, 4);
        const v = c.view.getInt32(p, true);
        note(CaptureKind.Integer, BigInt(v), 0, null, p);
        record?.set(f.name, BigInt(v));
        return;
      }
      case 6: {
        const p = take(c, 4);
        const v = c.view.getFloat32(p, true);
        note(CaptureKind.Real, 0n, v, null);
        record?.set(f.name, v);
        return;
      }
      case 7: {
        const p = take(c, 8);
        const v = c.view.getFloat64(p, true);
        note(CaptureKind.Real, 0n, v, null, p);
        record?.set(f.name, v);
        return;
      }
      case 10: {
        const p = take(c, 2);
        const v = c.view.getUint16(p, true);
        note(CaptureKind.Integer, BigInt(v), 0, null);
        record?.set(f.name, BigInt(v));
        return;
      }
      case 11: {
        const p = take(c, 8);
        const v = c.view.getBigInt64(p, true);
        note(CaptureKind.Integer, v, 0, null);
        record?.set(f.name, v);
        return;
      }
      case 8: {
        const len = u32(c);
        if (2 * len > c.end - c.pos) throw new Fail("end of payload");
        const p = take(c, 2 * len);
        const s = UTF16.decode(c.d.subarray(p, p + 2 * len));
        note(CaptureKind.Text, 0n, 0, s, p - 4);
        record?.set(f.name, s);
        return;
      }
      case 9:
        take(c, 16);
        return;
      case 13: {
        const args = f.args;
        if (!args || args.length !== 1 || args[0]!.fixed === null) throw new Fail("template field");
        const a = args[0]!;
        const item = schemaField(a.name, a.type, a.mods & 15, a.extra, a.fixed, a.ref, a.ref2, a.args);
        for (let i = 0; i < a.fixed!; i += 1) this.scalar(c, declaring, item, key === null ? null : `${key}/${i}`, depth, null);
        return;
      }
      case 14:
        this.readReference(c, declaring, f, key, depth, record);
        return;
      default:
        throw new Fail(`type ${f.type}`);
    }
  }

  private readReference(c: Context, declaring: SchemaClass, f: SchemaField, key: string | null, depth: number, record: RecordValues | null): void {
    const walk = c.walk;
    const lo = f.mods & 15;
    const atRoot = c.atRoot && depth === 0;
    if (lo === 3) {
      const offset = c.pos;
      const back = u32(c);
      walk.archiveReferences?.push({ offset, ownerQueueIndex: c.queueIndex, handle: back, queuedObject: null });
      if (back > 2 && back < 0xffffffff) walk.archiveKeys?.push({ offset: c.pos - 4, key: back, owned: false });
      if (key !== null) this.capture(c, key, CaptureKind.Integer, BigInt(back), 0, null, atRoot, declaring, f, offset);
      record?.set(f.name, BigInt(back));
      return;
    }
    if (lo === 1 || lo === 2 || lo === 4) {
      const handleAt = c.pos;
      const queuePosition = walk.queue.length;
      const handle = u32(c);
      let tag = 0;
      if (this.entityLayoutOf !== null && declaring.name === "ESEntity" && f.name === "m_blob" && this.queueEntityPayload(c, handle)) return;
      if (
        handle === 0xffffffff && declaring.name === "ESEntity" && f.name === "m_blob" && c.pos >= 20 && c.pos + 16 <= c.end &&
        c.d.subarray(c.pos - 20, c.pos - 4).every((value, i) => value === c.d[c.pos + i])
      ) {
        take(c, 16);
        if (walk.emptyEntityAt < 0) walk.emptyEntityAt = c.queueIndex;
        if (key !== null) this.capture(c, key, CaptureKind.PointerClass, -1n, 0, null, atRoot, declaring, f);
        record?.set(f.name, 0n);
        return;
      }
      if (handle !== 0) {
        tag = c.view.getUint16(take(c, 2), true);
        if (tag !== 0) {
          if (!this.classes.has(tag)) throw new Fail(`class tag ${tag}`);
          if (walk.queue.length >= 1_000_000) throw new Fail("queue");
          if (this.captureRootPointers && atRoot && key !== null) (walk.rootPointers ??= new Map()).set(key, walk.queue.length);
          walk.queue.push(tag);
        }
      }
      if (key !== null) {
        this.capture(c, key, CaptureKind.PointerClass, handle === 0 ? 0n : tag === 0 ? -1n : BigInt(tag), 0, null, atRoot, declaring, f,
          handleAt, queuePosition, tag !== 0 ? walk.queue.length - 1 : null);
      }
      walk.archiveReferences?.push({ offset: handleAt, ownerQueueIndex: c.queueIndex, handle, queuedObject: tag === 0 ? null : queuePosition });
      record?.set(f.name, BigInt(tag));
      if (handle > 2 && handle < 0xffffffff) walk.archiveKeys?.push({ offset: handleAt, key: handle, owned: tag !== 0 });
      return;
    }
    if (f.ref !== null) {
      const reference = f.ref;
      if (this.identifierClasses.has(reference)) {
        const p = take(c, this.idWidth);
        const id = this.idWidth === 8 ? c.view.getBigInt64(p, true) : BigInt(c.view.getInt32(p, true));
        if (key !== null) this.capture(c, key, CaptureKind.Integer, id, 0, null, atRoot, declaring, f, p, -1, null, true);
        record?.set(f.name, id);
        return;
      }
      const structAt = c.pos;
      const outerClass = c.declaring;
      const outerField = c.field;
      const inner = this.classes.get(reference);
      if (!inner) throw new Fail(`class ${reference} has no schema`);
      this.readObject(c, reference, depth + 1);
      c.declaring = outerClass;
      c.field = outerField;
      if (record !== null && declaring.name === "ESSchema" && f.name === "m_guid" && c.pos - structAt === 16) {
        record.set(f.name, hex(c.d.subarray(structAt, structAt + 16)));
      }
      if (key !== null && inner.name === "XYZ" && c.pos - structAt === 24) {
        for (let i = 0; i < 3; i += 1) {
          this.capture(c, `${key}@${i}`, CaptureKind.Real, 0n, c.view.getFloat64(structAt + 8 * i, true), null, atRoot, declaring, f);
        }
      }
      if (key !== null && inner.name === "ForgeTypeId") {
        const last = walk.records.at(-1);
        const forgeText = last && last.classId === reference ? last.values.get("m_typeId") : undefined;
        if (typeof forgeText === "string") this.capture(c, key, CaptureKind.Text, 0n, 0, forgeText, atRoot, declaring, f);
      }
      if (key !== null && c.pos - structAt === 16 && inner.name === "ExternalParamKey" && inner.fields.length === 1) {
        const guidField = inner.fields[0]!;
        const guidClass = guidField.ref !== null ? this.class(guidField.ref) : undefined;
        if (
          guidField.name === "m_guidValue" && guidField.type === 14 && guidField.mods === 0 && guidClass?.name === "GUIDvalue" &&
          guidClass.fields.length === 1 && guidClass.fields[0]!.name === "m_guid" && guidClass.fields[0]!.type === 9 && guidClass.fields[0]!.mods === 0
        ) {
          this.capture(c, key, CaptureKind.Text, 0n, 0, guidString(c.d.subarray(structAt, structAt + 16)), atRoot, declaring, f);
        }
      }
      return;
    }
    const handleAt = c.pos;
    const queuePosition = walk.queue.length;
    const handle = u32(c);
    let tag = 0;
    if (handle === 0xffffffff) {
      tag = c.view.getUint16(take(c, 2), true);
      if (!this.classes.has(tag)) throw new Fail(`class tag ${tag}`);
      if (walk.queue.length >= 1_000_000) throw new Fail("queue");
      walk.queue.push(tag);
    }
    walk.archiveReferences?.push({ offset: handleAt, ownerQueueIndex: c.queueIndex, handle, queuedObject: tag === 0 ? null : queuePosition });
    if (key !== null) {
      this.capture(c, key, CaptureKind.PointerClass, handle === 0 ? 0n : tag === 0 ? -1n : BigInt(tag), 0, null, atRoot, declaring, f,
        handleAt, -1, tag !== 0 ? walk.queue.length - 1 : null);
    }
    if (handle > 2 && handle < 0xffffffff) walk.archiveKeys?.push({ offset: handleAt, key: handle, owned: false });
  }
}

/** The tag a record body starts with, or -1. */
export function bodyTag(body: Uint8Array): number {
  return body.length >= 2 ? body[0]! | (body[1]! << 8) : -1;
}
