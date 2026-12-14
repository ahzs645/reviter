/**
 * A wall's `GElement` archive as a graph of objects, rebuilt with canonical handles after objects are added,
 * replaced or reordered.
 *
 * Port of RvtIO `src/RvtIO/Writing/WallGeometryArchive.cs` (MIT, copyright (c) 2026 mahach666; see
 * THIRD-PARTY-NOTICES.md), part of the partial class `WallHeightWriter`.
 */

import { GElementArchiveHandles } from "./g-element-archive-handles.ts";
import { CaptureKind, type Capture } from "./wide-block-walker.ts";
import { intBytes, layout, type Archive } from "./wall-height-writer.ts";

export type Reference = { readonly target: Node | null; readonly owns: boolean };

export function reference(target: Node | null, owns = false): Reference {
  return { target, owns };
}

export type Change = { readonly length: number; readonly prefix: Uint8Array; readonly references: readonly Reference[] };

function change(length: number, prefix: Uint8Array, references: readonly Reference[]): Change {
  return { length, prefix, references };
}

class ByteWriter {
  private chunks: Uint8Array[] = [];
  private size = 0;
  write(bytes: Uint8Array): void {
    this.chunks.push(bytes.slice());
    this.size += bytes.length;
  }
  u32(value: number): void {
    const bytes = new Uint8Array(4);
    new DataView(bytes.buffer).setUint32(0, value >>> 0, true);
    this.write(bytes);
  }
  u16(value: number): void {
    this.write(new Uint8Array([value & 0xff, (value >>> 8) & 0xff]));
  }
  toArray(): Uint8Array {
    const out = new Uint8Array(this.size);
    let at = 0;
    for (const chunk of this.chunks) {
      out.set(chunk, at);
      at += chunk.length;
    }
    return out;
  }
}

/** A `SortedDictionary<int, Change>`. */
export class SortedEdits {
  private readonly map = new Map<number, Change>();
  private sortedKeys: number[] | null = null;

  get(offset: number): Change | undefined {
    return this.map.get(offset);
  }
  set(offset: number, value: Change): void {
    if (!this.map.has(offset))
      this.sortedKeys = null;
    this.map.set(offset, value);
  }
  add(offset: number, value: Change): void {
    if (this.map.has(offset))
      throw new Error("An item with the same key has already been added.");
    this.set(offset, value);
  }
  remove(offset: number): boolean {
    const removed = this.map.delete(offset);
    if (removed)
      this.sortedKeys = null;
    return removed;
  }
  *entries(): Iterable<[number, Change]> {
    this.sortedKeys ??= [...this.map.keys()].sort((a, b) => a - b);
    for (const key of this.sortedKeys)
      yield [key, this.map.get(key)!];
  }
}

export class Node {
  readonly edits = new SortedEdits();
  private readonly source: Archive;
  private readonly index: number;
  readonly start: number;
  private readonly end: number;
  readonly classTag: number;

  constructor(source: Archive, index: number, start: number, end: number, classTag: number) {
    this.source = source;
    this.index = index;
    this.start = start;
    this.end = end;
    this.classTag = classTag;
  }

  get length(): number {
    return this.end - this.start;
  }

  get bytes(): Uint8Array {
    return this.source.body.subarray(this.start, this.end);
  }

  clone(): Node {
    const clone = new Node(this.source, this.index, this.start, this.end, this.classTag);
    for (const [offset, edit] of this.edits.entries())
      clone.edits.add(offset, edit);
    return clone;
  }

  integer(field: string): number {
    return this.source.int32(this.index, field);
  }

  private offset(field: string): number {
    return this.source.field(this.index, field).valueOffset - this.start;
  }

  private view(): DataView {
    const bytes = this.bytes;
    return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  real(field: string): number {
    return this.readReal(this.source.field(this.index, field));
  }

  pair(field: string): { first: number; last: number } {
    const values = this.source.values(this.index, field);
    if (values.length !== 2)
      throw layout();
    return { first: this.readReal(values[0]!), last: this.readReal(values[1]!) };
  }

  private readReal(capture: Capture): number {
    const offset = capture.valueOffset - this.start;
    if (capture.kind !== CaptureKind.Real || offset < 0 || offset > this.length - 8)
      throw layout();
    const value = this.view().getFloat64(offset, true);
    if (!Number.isFinite(value))
      throw layout();
    return value;
  }

  ref(field: string): Node | null {
    const found = this.edits.get(this.offset(field));
    return found !== undefined && found.prefix.length === 0 && found.references.length === 1 ? found.references[0]!.target : null;
  }

  target(field: string): Node {
    const found = this.ref(field);
    if (found === null)
      throw layout();
    return found;
  }

  ownedList(field: string): Node[] {
    const count = this.integer(field + "#");
    const result: Node[] = [];
    for (let i = 0; i < count; i++)
      result.push(this.target(`${field}@${i}`));
    return result;
  }

  replace(offset: number, length: number, target: Reference): void {
    this.edits.set(offset, change(length, new Uint8Array(0), [target]));
  }

  setWeak(field: string, target: Node | null): void {
    this.replace(this.offset(field), 4, reference(target));
  }

  setOwned(field: string, target: Node | null): void {
    const offset = this.offset(field);
    const length = this.view().getUint32(offset, true) === 0 ? 4 : 6;
    this.replace(offset, length, reference(target, true));
  }

  replaceOwnedList(field: string, targets: readonly Node[]): void {
    const startOffset = this.offset(field + "#");
    const oldCount = this.integer(field + "#");
    for (let i = 0; i < oldCount; i++)
      if (this.offset(`${field}@${i}`) !== startOffset + 4 + 6 * i || !this.edits.remove(startOffset + 4 + 6 * i))
        throw layout();
    this.edits.set(startOffset, change(4 + 6 * oldCount, intBytes(targets.length), targets.map((n) => reference(n, true))));
  }

  setTag(tag: number): void {
    this.edits.set(this.offset("GInfo.m_tag"), change(4, intBytes(tag), []));
  }

  setIntersectionFace(style: number, idWidth: number, guide: boolean): void {
    const flagsAt = this.offset("GFace.m_pFirstLoop") - 4;
    const sideFlagsAt = this.offset("GFace.m_cutType") + 4;
    const styleAt = this.offset("GFace.m_renderStyleId");
    if (flagsAt < 0 || flagsAt > this.length - 4 || sideFlagsAt < 0 || sideFlagsAt > this.length - 4
      || styleAt < 0 || styleAt > this.length - idWidth
      || this.view().getInt32(flagsAt, true) !== this.integer("GInfo.m_flags")
      || this.view().getInt32(sideFlagsAt, true) !== 4
      || this.integer("GFace.m_faceFlags_v9") !== 4 || this.integer("GFace.m_renderStyleId") !== -1
      || this.integer("GFace.m_oBackgroundFilling") !== 0 || this.ref("GFace.m_pGFilling") !== null)
      throw layout();
    // The two guide planes retain geometry tags but have no loops or fill in the wall solid.
    this.edits.set(flagsAt, change(4, intBytes(guide ? 0x8204 : 0x88004), []));
    this.edits.set(sideFlagsAt, change(4, intBytes(6), []));
    const identifier = new Uint8Array(idWidth);
    const view = new DataView(identifier.buffer);
    if (idWidth === 4)
      view.setInt32(0, style, true);
    else
      view.setBigInt64(0, BigInt(style), true);
    this.edits.set(styleAt, change(idWidth, identifier, []));
  }

  setOpeningBorderActive(active: boolean): void {
    const offset = this.offset("GEdge.m_flags");
    const flags = this.integer("GEdge.m_flags");
    if (offset !== this.length - 1 || (flags !== 6 && flags !== 7) || (active && flags !== 6))
      throw layout();
    this.setEdgeFlags(active ? 7 : 6);
  }

  setEdgeFlags(flags: number): void {
    const offset = this.offset("GEdge.m_flags");
    const current = this.integer("GEdge.m_flags");
    if (offset !== this.length - 1 || (current !== 6 && current !== 7) || (flags !== 6 && flags !== 7))
      throw layout();
    this.edits.set(offset, change(1, new Uint8Array([flags]), []));
  }

  setMirroredCutFill(): void {
    const offset = this.offset("FillPatternPlacer.m_isMirrored");
    const value = this.bytes[offset];
    if (value !== 0 && value !== 1)
      throw layout();
    this.edits.set(offset, change(1, new Uint8Array([1]), []));
  }

  setReal(field: string, value: number): void {
    this.setRealCapture(this.source.field(this.index, field), value);
  }

  setPair(field: string, first: number, last: number): void {
    const values = this.source.values(this.index, field);
    if (values.length !== 2)
      throw layout();
    this.setRealCapture(values[0]!, first);
    this.setRealCapture(values[1]!, last);
  }

  private setRealCapture(capture: Capture, value: number): void {
    if (capture.kind !== CaptureKind.Real || !Number.isFinite(value))
      throw layout();
    const bytes = new Uint8Array(8);
    new DataView(bytes.buffer).setFloat64(0, value, true);
    this.edits.set(capture.valueOffset - this.start, change(bytes.length, bytes, []));
  }
}

// Rebuilding the object list can move an owning pointer after its first back reference.
export class GeometryArchive {
  readonly root: Node;

  constructor(source: Archive) {
    const walk = source.walk;
    this.root = new Node(source, -1, 0, walk.queueStart[0]!, 0);
    const objects = walk.queue.map((tag, index) => {
      if (tag < 0 || tag > 0xffff)
        throw new RangeError("Arithmetic operation resulted in an overflow.");
      return new Node(source, index, walk.queueStart[index]!,
        index + 1 === walk.queue.length ? source.body.length : walk.queueStart[index + 1]!, tag);
    });
    const byHandle = new Map<number, Node>();
    for (const r of walk.archiveReferences!) {
      if (r.queuedObject === null || r.queuedObject === undefined)
        continue;
      if (byHandle.has(r.handle))
        throw new Error("An item with the same key has already been added.");
      byHandle.set(r.handle, objects[r.queuedObject]!);
    }
    for (const r of walk.archiveReferences!) {
      if (r.handle < 3)
        continue;
      const target = byHandle.get(r.handle);
      if (target === undefined)
        throw layout();
      const owner = r.ownerQueueIndex < 0 ? this.root : objects[r.ownerQueueIndex]!;
      const owns = r.queuedObject !== null && r.queuedObject !== undefined;
      owner.replace(r.offset - owner.start, owns ? 6 : 4, reference(target, owns));
    }
    const built = this.build();
    if (built.length !== source.body.length || built.some((b, i) => b !== source.body[i]))
      throw layout();
  }

  build(): Uint8Array {
    const handles = new GElementArchiveHandles();
    const identities = new Map<Node, number>();
    const owned = new Set<Node>([this.root]);
    const order: Node[] = [this.root];
    const writer = new ByteWriter();
    for (let i = 0; i < order.length; i++) {
      const node = order[i]!;
      let pos = 0;
      for (const [offset, edit] of node.edits.entries()) {
        if (offset < pos || offset > node.length - edit.length)
          throw layout();
        writer.write(node.bytes.subarray(pos, offset));
        writer.write(edit.prefix);
        for (const ref of edit.references) {
          const target = ref.target;
          if (target === null) {
            writer.u32(0);
            continue;
          }
          let identity = identities.get(target);
          if (identity === undefined) {
            identity = identities.size + 3;
            identities.set(target, identity);
          }
          writer.u32(handles.assign(identity));
          if (!ref.owns)
            continue;
          if (owned.has(target))
            throw layout();
          owned.add(target);
          writer.u16(target.classTag);
          order.push(target);
        }
        pos = offset + edit.length;
      }
      writer.write(node.bytes.subarray(pos));
    }
    if (owned.size !== identities.size + 1)
      throw layout();
    return writer.toArray();
  }
}
