/**
 * Schema-driven walk of one element record body (a channel 102 record of a
 * partition), driven only by the class schema the file carries in
 * `Formats/Latest`, by class and field name.
 *
 * Ported from RvtIO `src/RvtIO/Parsing/WideBlockWalker.cs` (MIT, copyright (c)
 * 2026 mahach666; see THIRD-PARTY-NOTICES.md), without its extensible-storage
 * entity schemas, record dictionaries and resume scan: a walk that cannot be
 * read exactly is reported as such and the writers refuse it.
 *
 * A record body is the class tag (u16) followed by the stored fields of the
 * class chain, base class first, in schema order (the "root" fields). After
 * them comes one object per owned pointer the root and every object queued, in
 * queue order. Field grammar, as RvtIO gives it:
 *   container (item mode): 0 single, 1 fixed array of `size` items,
 *     5 u32 count (0xFFFFFFFF = empty) and items, 6 text
 *   scalar by type: 1,2 = 1 byte; 3 = 2; 4,5,6 = 4; 7,11 = 8; 10 = 2 (class tag);
 *     8 = u32 length and UTF-16 text; 9 = 16 (GUID);
 *     13 = `element.size` items of the element type;
 *     14 by the loading mode:
 *       3 back reference: u32;
 *       1, 2, 4 owned pointer: u32 handle, then when not 0 a u16 class tag; the
 *         object is queued;
 *       0 with a class reference: the class's fields inline (an ElementId is
 *         Identifier.m_id or m_id64);
 *       0 without: u32 handle, then when it is 0xFFFFFFFF a u16 class tag (queued).
 * The walk is exact when the position after the last queued object is the end
 * of the body.
 */

import type { SchemaStream, SchemaStreamClass, SchemaStreamProperty } from "../schema-reader.ts";

export type CaptureKind = "integer" | "real" | "text" | "pointer";

/** One scalar read by the walk. */
export type WalkCapture = {
  declaringClass: string;
  field: string;
  kind: CaptureKind;
  /** Integers and element ids as bigint; for a pointer the class tag (0 = null, -1 = untagged). */
  integer?: bigint;
  real?: number;
  text?: string;
  /** Byte offset of the value in the body (for text: of its u32 length; for a pointer: of its handle). */
  offset: number;
  /** -1 for the root fields, otherwise the index in {@link RecordWalk.queue} of the object read. */
  queueIndex: number;
  /** Read among the root fields at depth 0 (not inside an inline structure). */
  atRoot: boolean;
  /** For a counted array: true on the capture of its count. */
  count?: boolean;
  isElementId?: boolean;
  /** For an owned pointer that queued an object: the index of that object. */
  targetQueueIndex?: number;
  /** For a pointer: the queue length before it was read, the index its object has or would have. */
  queuePosition?: number;
};

export type RecordWalk = {
  classId: number;
  rootRead: boolean;
  exact: boolean;
  error?: string;
  position: number;
  /** Class tag of every queued object, in queue order. */
  queue: number[];
  /** Body offset at which each queued object's fields start. */
  queueStart: number[];
  captures: WalkCapture[];
  /** Index of the first queued object that held an extensible storage entity whose values were passed; -1 when none. */
  emptyEntityAt: number;
};

type Field = { declaring: SchemaStreamClass; property: SchemaStreamProperty };

class Stop extends Error {}

const MAX_QUEUE = 1_000_000;
const MAX_DEPTH = 40;
const MAX_STEPS = 50_000_000;

export class RecordWalker {
  readonly classes: Map<number, SchemaStreamClass>;
  private readonly chains = new Map<number, Field[]>();
  private readonly identifierClasses = new Set<number>();
  readonly idWidth: 4 | 8;

  constructor(schema: SchemaStream) {
    this.classes = schema.classesByIndex;
    for (const entry of schema.classes) if (entry.name === "ElementId") this.identifierClasses.add(entry.index);
    const identifier = schema.classes.find((entry) => entry.name === "Identifier");
    const first = identifier?.properties.find((property) => (property.unknownWord & 2) === 0);
    this.idWidth = first?.fieldType === 4 ? 4 : 8;
  }

  className(id: number): string | undefined {
    return this.classes.get(id)?.name;
  }

  /** True when the class is, or derives from, the named class. */
  isA(id: number, name: string): boolean {
    for (let guard = 0, at: number | undefined = id; at && guard < 64; guard += 1) {
      const entry = this.classes.get(at);
      if (!entry) return false;
      if (entry.name === name) return true;
      at = parentIndex(entry);
    }
    return false;
  }

  /** The stored fields of the class chain, base first. */
  storedFields(id: number): Field[] {
    const cached = this.chains.get(id);
    if (cached) return cached;
    const order: SchemaStreamClass[] = [];
    for (let guard = 0, at: number | undefined = id; at; guard += 1) {
      if (guard >= 64) throw new Stop(`class ${id} nests too deep`);
      const entry = this.classes.get(at);
      if (!entry) throw new Stop(`class ${at} has no schema`);
      order.push(entry);
      at = parentIndex(entry);
    }
    order.reverse();
    const fields = order.flatMap((declaring) =>
      declaring.properties.filter(isStored).map((property) => ({ declaring, property })),
    );
    this.chains.set(id, fields);
    return fields;
  }

  /** Walks a whole record body (class tag first). */
  walk(body: Uint8Array, options: { rootOnly?: boolean } = {}): RecordWalk {
    const classId = body.length >= 2 ? body[0]! | (body[1]! << 8) : -1;
    const walk: RecordWalk = {
      classId,
      rootRead: false,
      exact: false,
      position: 2,
      queue: [],
      queueStart: [],
      captures: [],
      emptyEntityAt: -1,
    };
    const context: Context = {
      bytes: body,
      view: new DataView(body.buffer, body.byteOffset, body.byteLength),
      pos: 2,
      end: body.length,
      walk,
      atRoot: true,
      queueIndex: -1,
      steps: 0,
    };
    try {
      if (!this.classes.has(classId)) throw new Stop(`class tag ${classId}`);
      for (const { declaring, property } of this.storedFields(classId)) this.readField(context, declaring, property, 0);
      walk.rootRead = true;
      if (!options.rootOnly) {
        context.atRoot = false;
        for (let index = 0; index < walk.queue.length; index += 1) {
          context.queueIndex = index;
          walk.queueStart.push(context.pos);
          this.readObject(context, walk.queue[index]!, 1);
        }
        walk.exact = context.pos === context.end;
      }
    } catch (error) {
      if (!(error instanceof Stop)) throw error;
      walk.error = error.message;
    }
    walk.position = context.pos;
    return walk;
  }

  private readObject(c: Context, classId: number, depth: number): void {
    if (depth > MAX_DEPTH) throw new Stop("depth");
    if (++c.steps > MAX_STEPS) throw new Stop("step budget");
    for (const { declaring, property } of this.storedFields(classId)) this.readField(c, declaring, property, depth);
  }

  private readField(c: Context, declaring: SchemaStreamClass, property: SchemaStreamProperty, depth: number): void {
    const mode = property.itemMode;
    if (mode === 1) {
      const n = property.size ?? 0;
      for (let i = 0; i < n; i += 1) this.scalar(c, declaring, property, depth);
      return;
    }
    if (mode === 5) {
      const countAt = c.pos;
      let n = u32(c);
      if (n === 0xffffffff) n = 0;
      if (n > c.end - c.pos) throw new Stop(`count ${n} at ${declaring.name}.${property.name}`);
      this.note(c, declaring, property, depth, { kind: "integer", integer: BigInt(n), offset: countAt, count: true });
      if ((property.fieldType === 1 || property.fieldType === 2) && property.loadingMode === 0) {
        take(c, n);
        return;
      }
      for (let i = 0; i < n; i += 1) this.scalar(c, declaring, property, depth);
      return;
    }
    // Single values (0), text (6) and any other item mode are read as one scalar, as RvtIO does.
    this.scalar(c, declaring, property, depth);
  }

  private note(
    c: Context,
    declaring: SchemaStreamClass,
    property: SchemaStreamProperty,
    depth: number,
    value: Omit<WalkCapture, "declaringClass" | "field" | "queueIndex" | "atRoot">,
  ): void {
    c.walk.captures.push({
      declaringClass: declaring.name,
      field: property.name,
      queueIndex: c.queueIndex,
      atRoot: c.atRoot && depth === 0,
      ...value,
    });
  }

  private scalar(c: Context, declaring: SchemaStreamClass, property: SchemaStreamProperty, depth: number): void {
    if (++c.steps > MAX_STEPS) throw new Stop("step budget");
    switch (property.fieldType) {
      case 1:
      case 2: {
        const at = take(c, 1);
        this.note(c, declaring, property, depth, { kind: "integer", integer: BigInt(c.bytes[at]!), offset: at });
        return;
      }
      case 3: {
        const at = take(c, 2);
        this.note(c, declaring, property, depth, { kind: "integer", integer: BigInt(c.view.getInt16(at, true)), offset: at });
        return;
      }
      case 4:
      case 5: {
        const at = take(c, 4);
        this.note(c, declaring, property, depth, { kind: "integer", integer: BigInt(c.view.getInt32(at, true)), offset: at });
        return;
      }
      case 6: {
        const at = take(c, 4);
        this.note(c, declaring, property, depth, { kind: "real", real: c.view.getFloat32(at, true), offset: at });
        return;
      }
      case 7: {
        const at = take(c, 8);
        this.note(c, declaring, property, depth, { kind: "real", real: c.view.getFloat64(at, true), offset: at });
        return;
      }
      case 10: {
        const at = take(c, 2);
        this.note(c, declaring, property, depth, { kind: "integer", integer: BigInt(c.view.getUint16(at, true)), offset: at });
        return;
      }
      case 11: {
        const at = take(c, 8);
        this.note(c, declaring, property, depth, { kind: "integer", integer: c.view.getBigInt64(at, true), offset: at });
        return;
      }
      case 8: {
        const lengthAt = c.pos;
        const units = u32(c);
        if (2 * units > c.end - c.pos) throw new Stop("end of payload");
        const at = take(c, 2 * units);
        let text = "";
        for (let i = 0; i < units; i += 1) text += String.fromCharCode(c.view.getUint16(at + 2 * i, true));
        this.note(c, declaring, property, depth, { kind: "text", text, offset: lengthAt });
        return;
      }
      case 9:
        take(c, 16);
        return;
      case 13: {
        const element = property.element;
        if (!element || element.size === undefined) throw new Stop("template field");
        const item: SchemaStreamProperty = { ...element, itemMode: 0 };
        for (let i = 0; i < element.size; i += 1) this.scalar(c, declaring, item, depth);
        return;
      }
      case 14:
        this.reference(c, declaring, property, depth);
        return;
      default:
        throw new Stop(`type ${property.fieldType}`);
    }
  }

  private queue(c: Context, tag: number): number {
    if (!this.classes.has(tag)) throw new Stop(`class tag ${tag}`);
    if (c.walk.queue.length >= MAX_QUEUE) throw new Stop("queue");
    c.walk.queue.push(tag);
    return c.walk.queue.length - 1;
  }

  private reference(c: Context, declaring: SchemaStreamClass, property: SchemaStreamProperty, depth: number): void {
    const loading = property.loadingMode;
    if (loading === 3) {
      const at = c.pos;
      this.note(c, declaring, property, depth, { kind: "integer", integer: BigInt(u32(c)), offset: at });
      return;
    }
    if (loading === 1 || loading === 2 || loading === 4) {
      const handleAt = c.pos;
      const queuePosition = c.walk.queue.length;
      const handle = u32(c);
      // Without the entity schemas, an extensible storage entity whose schema GUID behind the handle repeats
      // the pair key in front of it is passed, and nothing is queued for its values.
      if (
        handle === 0xffffffff &&
        declaring.name === "ESEntity" &&
        property.name === "m_blob" &&
        c.pos >= 20 &&
        c.pos + 16 <= c.end &&
        c.bytes.subarray(c.pos - 20, c.pos - 4).every((value, i) => value === c.bytes[c.pos + i])
      ) {
        take(c, 16);
        if (c.walk.emptyEntityAt < 0) c.walk.emptyEntityAt = c.queueIndex;
        this.note(c, declaring, property, depth, { kind: "pointer", integer: -1n, offset: handleAt });
        return;
      }
      let tag = 0;
      let target: number | undefined;
      if (handle !== 0) {
        tag = c.view.getUint16(take(c, 2), true);
        if (tag !== 0) target = this.queue(c, tag);
      }
      this.note(c, declaring, property, depth, {
        kind: "pointer",
        integer: handle === 0 ? 0n : tag === 0 ? -1n : BigInt(tag),
        offset: handleAt,
        targetQueueIndex: target,
        queuePosition,
      });
      return;
    }
    const staticType = property.staticType;
    const reference = staticType && (staticType.kind === "inline" || staticType.kind === "reference") ? staticType.index : undefined;
    if (reference !== undefined) {
      if (this.identifierClasses.has(reference)) {
        const at = take(c, this.idWidth);
        const id = this.idWidth === 8 ? c.view.getBigInt64(at, true) : BigInt(c.view.getInt32(at, true));
        this.note(c, declaring, property, depth, { kind: "integer", integer: id, offset: at, isElementId: true });
        return;
      }
      this.readObject(c, reference, depth + 1);
      return;
    }
    const handleAt = c.pos;
    const queuePosition = c.walk.queue.length;
    const handle = u32(c);
    let tag = 0;
    let target: number | undefined;
    if (handle === 0xffffffff) {
      tag = c.view.getUint16(take(c, 2), true);
      target = this.queue(c, tag);
    }
    this.note(c, declaring, property, depth, {
      kind: "pointer",
      integer: handle === 0 ? 0n : tag === 0 ? -1n : BigInt(tag),
      offset: handleAt,
      targetQueueIndex: target,
      queuePosition,
    });
  }
}

type Context = {
  bytes: Uint8Array;
  view: DataView;
  pos: number;
  end: number;
  walk: RecordWalk;
  atRoot: boolean;
  queueIndex: number;
  steps: number;
};

function take(c: Context, n: number): number {
  if (n < 0 || c.pos + n > c.end) throw new Stop("end of payload");
  const at = c.pos;
  c.pos += n;
  return at;
}

function u32(c: Context): number {
  return c.view.getUint32(take(c, 4), true);
}

function isStored(property: SchemaStreamProperty): boolean {
  return (property.unknownWord & 2) === 0;
}

function parentIndex(entry: SchemaStreamClass): number | undefined {
  const parent = entry.parent;
  return parent.kind === "inline" || parent.kind === "reference" ? parent.index : undefined;
}
