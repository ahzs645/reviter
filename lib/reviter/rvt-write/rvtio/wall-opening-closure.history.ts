/**
 * The geometry history of a wall and its rectangular openings: the generator table, the face and edge
 * history tables, and the byte edits of one opening transition.
 *
 * Port of RvtIO `src/RvtIO/Writing/WallOpeningClosure.History.cs` (MIT, copyright (c) 2026 mahach666; see
 * THIRD-PARTY-NOTICES.md). The partial class `OpeningTransition` is defined here; its other methods live in
 * `wall-opening-closure.ts`, `wall-opening-top-cut.ts` and `wall-opening-activation.ts` as functions of the
 * transition, which the methods below call.
 */

import * as ParameterWriter from "./parameter-writer.ts";
import { CaptureKind, type Capture } from "./wide-block-walker.ts";
import {
  int32Bytes,
  intBytes,
  layout,
  OpeningCut,
  type Archive,
  type CutterGeometry,
  type HeightInterval,
  type OpeningInterval,
} from "./wall-height-writer.ts";
import { rebuild } from "./wall-opening-closure.ts";

/** A history key `(A, B, C, D)`. */
export type Key = readonly [number, number, number, number];

const keyString = (key: Key) => key.join(",");

function compareKeys(a: Key, b: Key): number {
  for (let i = 0; i < 4; i++)
    if (a[i] !== b[i])
      return a[i]! < b[i]! ? -1 : 1;
  return 0;
}

/**
 * A .NET `Dictionary<TKey, TValue>`: enumeration follows the entry slots, and a removed slot is reused by the next
 * addition (most recently freed first), which moves that addition into the removed entry's place.
 */
export class NetDictionary<K, V> {
  private readonly slotKeys: K[] = [];
  private readonly slotValues: V[] = [];
  private readonly used: boolean[] = [];
  private readonly index = new Map<K, number>();
  private readonly free: number[] = [];

  static from<K, V>(entries: Iterable<readonly [K, V]>): NetDictionary<K, V> {
    const result = new NetDictionary<K, V>();
    for (const [key, value] of entries)
      result.add(key, value);
    return result;
  }

  get size(): number {
    return this.index.size;
  }

  has(key: K): boolean {
    return this.index.has(key);
  }

  get(key: K): V | undefined {
    const slot = this.index.get(key);
    return slot === undefined ? undefined : this.slotValues[slot];
  }

  /** The indexer's setter. */
  set(key: K, value: V): void {
    const slot = this.index.get(key);
    if (slot !== undefined)
      this.slotValues[slot] = value;
    else
      this.insert(key, value);
  }

  add(key: K, value: V): void {
    if (!this.tryAdd(key, value))
      throw new Error("An item with the same key has already been added.");
  }

  tryAdd(key: K, value: V): boolean {
    if (this.index.has(key))
      return false;
    this.insert(key, value);
    return true;
  }

  remove(key: K): boolean {
    const slot = this.index.get(key);
    if (slot === undefined)
      return false;
    this.index.delete(key);
    this.used[slot] = false;
    this.free.push(slot);
    return true;
  }

  private insert(key: K, value: V): void {
    const slot = this.free.length !== 0 ? this.free.pop()! : this.used.length;
    this.slotKeys[slot] = key;
    this.slotValues[slot] = value;
    this.used[slot] = true;
    this.index.set(key, slot);
  }

  *entries(): IterableIterator<[K, V]> {
    for (let i = 0; i < this.used.length; i++)
      if (this.used[i])
        yield [this.slotKeys[i]!, this.slotValues[i]!];
  }

  *keys(): IterableIterator<K> {
    for (const [key] of this.entries())
      yield key;
  }

  *values(): IterableIterator<V> {
    for (const [, value] of this.entries())
      yield value;
  }

  [Symbol.iterator](): IterableIterator<[K, V]> {
    return this.entries();
  }
}

export type ByteEdit = { start: number; end: number; bytes: Uint8Array };

export function integerOf(capture: Capture): number {
  if (capture.kind !== CaptureKind.Integer || capture.integer < -2147483648n || capture.integer > 2147483647n)
    throw layout();
  return Number(capture.integer);
}

function encode(values: readonly number[]): Uint8Array {
  return int32Bytes(values);
}

export class History {
  private readonly rows = new Map<string, { key: Key; tag: number }>();
  private sorted: { key: Key; tag: number }[] | null = null;
  private readonly start: number;
  private readonly end: number;
  private readonly width: number;

  constructor(archive: Archive, node: number, kind: string, width: number) {
    this.width = width;
    const count = archive.field(node, `GeomGenerator.m_${kind.toLowerCase()}HistTable#`);
    const ids = archive.values(node, `${kind}HistEntry.m_id`).map(integerOf);
    const keys: number[][] = [];
    for (let i = 0; i < width; i++)
      keys.push(archive.values(node, `${kind}Hist.m_keys@${i}`).map(integerOf));
    if (BigInt(ids.length) !== count.integer || keys.some((k) => k.length !== ids.length) || new Set(ids).size !== ids.length)
      throw layout();
    for (let i = 0; i < ids.length; i++)
      this.add([keys[0]![i]!, keys[1]![i]!, keys[2]![i]!, width === 4 ? keys[3]![i]! : 0], ids[i]!);
    this.start = count.valueOffset;
    const data = this.bytes();
    this.end = this.start + data.length;
    if (!archive.matches(this.start, this.end, data))
      throw layout();
  }

  private ordered(): { key: Key; tag: number }[] {
    this.sorted ??= [...this.rows.values()].sort((a, b) => compareKeys(a.key, b.key));
    return this.sorted;
  }

  get tags(): number[] {
    return this.ordered().map((row) => row.tag);
  }

  selectTags(match: (key: Key) => boolean): number[] {
    return this.ordered().filter((row) => match(row.key)).map((row) => row.tag);
  }

  contains(key: Key): boolean {
    return this.rows.has(keyString(key));
  }

  get(key: Key): number {
    const row = this.rows.get(keyString(key));
    if (row === undefined)
      throw layout();
    return row.tag;
  }

  add(key: Key, tag: number): void {
    if (tag <= 0 || this.rows.has(keyString(key)))
      throw layout();
    this.rows.set(keyString(key), { key: [key[0], key[1], key[2], key[3]], tag });
    this.sorted = null;
  }

  replacement(): ByteEdit {
    return { start: this.start, end: this.end, bytes: this.bytes() };
  }

  private bytes(): Uint8Array {
    const values = [this.rows.size];
    for (const { key, tag } of this.ordered()) {
      values.push(tag, key[0], key[1], key[2]);
      if (this.width === 4)
        values.push(key[3]);
    }
    return encode(values);
  }
}

export class OpeningTransition {
  readonly _wall: Archive;
  readonly _opening: OpeningInterval;
  readonly _generators: number[];
  readonly _baseGenerator: number;
  readonly _openingGenerator: number;
  readonly _tableStart: number;
  readonly _tableEnd: number;
  readonly _baseFaces: History;
  readonly _baseEdges: History;
  readonly _openingFaces: History;
  readonly _openingEdges: History;
  readonly _sideA: number;
  readonly _sideB: number;
  readonly _roof: number;
  _sill = 0;
  _left = 0;
  _right = 0;
  _head = 0;
  _headEdgeA = 0;
  _headEdgeB = 0;
  readonly _boundary: number;
  _sillEdgeA = 0;
  _sillEdgeB = 0;
  readonly _throughBottom: boolean;
  _createdHead = false;
  _addedTags = 0;
  readonly _edits: ByteEdit[] = [];

  constructor(wall: Archive, opening: OpeningInterval, removesCuts: boolean, activatesCuts: boolean, replaysFloor: boolean) {
    this._wall = wall;
    this._opening = opening;
    const tables = [...wall.nodes("GeomTable")];
    const baseSteps = [...wall.nodes("BaseWallGStep")];
    if (tables.length !== 1 || baseSteps.length !== 1)
      throw layout();
    const table = tables[0]!, baseStep = baseSteps[0]!;
    if (wall.integer(table, "GeomTable.m_bigTableOwner") !== 0n
      || wall.integer(table, "GeomTable.m_materialMarkers#") !== 0n
      || wall.integer(table, "GeomTable.m_faceTypeMarkers#") !== 0n)
      throw layout();
    this._baseGenerator = wall.int32(baseStep, "GeomGenerator.m_id");
    this._openingGenerator = wall.int32(opening.step, "GeomGenerator.m_id");
    this._generators = wall.values(table, "GeomTabEntry.m_geomGeneratorId").map(integerOf);
    const count = wall.field(table, "GeomTable.m_table#");
    this._tableStart = count.valueOffset;
    this._tableEnd = wall.field(table, "GeomTable.m_bigTableOwner").valueOffset;
    if (count.integer !== BigInt(this._generators.length) || this._baseGenerator <= 0 || this._openingGenerator <= 0
      || this._baseGenerator === this._openingGenerator
      || !wall.matches(this._tableStart, this._tableEnd, encode([this._generators.length, ...this._generators])))
      throw layout();

    this._baseFaces = new History(wall, baseStep, "Face", 3);
    this._baseEdges = new History(wall, baseStep, "Edge", 4);
    this._openingFaces = new History(wall, opening.step, "Face", 3);
    this._openingEdges = new History(wall, opening.step, "Edge", 4);
    this._sideA = this._baseFaces.get([2, -1, -1, 0]);
    this._sideB = this._baseFaces.get([1, -1, -1, 0]);
    this._roof = this._baseFaces.get([3, 3, -1, 0]);
    this._throughBottom = replaysFloor || opening.cut === OpeningCut.ThroughBottom || opening.destination === OpeningCut.ThroughBottom;
    this._boundary = this._throughBottom ? this._baseFaces.get([3, 2, -1, 0]) : this._roof;
    if (![...this._baseFaces.tags, ...this._baseEdges.tags].every((t) => this.generator(t) === this._baseGenerator))
      throw layout();
    if (activatesCuts)
      return;
    this._sill = this._openingFaces.get([5, 1, -1, 0]);
    this._left = this._openingFaces.get([5, 5, -1, 0]);
    this._right = this._openingFaces.get([5, 13, -1, 0]);
    const openingFace = (slot: number) => wall.int32(opening.step, `WallRectOpeningGStep.m_OpeningFacesIds@${slot}`);
    if (openingFace(0) !== (opening.cut === OpeningCut.ThroughBottom ? -1 : this._sill)
      || openingFace(2) !== this._left || openingFace(3) !== this._right
      || ![...this._openingFaces.tags, ...this._openingEdges.tags].every((t) => this.generator(t) === this._openingGenerator))
      throw layout();

    // Removing a cut keeps all assigned tags and never needs to allocate the missing head of a notch.
    if (removesCuts)
      return;

    const headKey: Key = [5, 0, -1, 0];
    if (this._openingFaces.contains(headKey)) {
      this._head = this._openingFaces.get(headKey);
      this._headEdgeA = this._openingEdges.get([17, this._sideA, this._head, 0]);
      this._headEdgeB = this._openingEdges.get([17, this._sideB, this._head, 0]);
    } else {
      if (opening.cut !== OpeningCut.ThroughTop)
        throw layout();
      this._head = this._generators.length;
      this._headEdgeA = this._head + 1;
      this._headEdgeB = this._head + 2;
      this._openingFaces.add(headKey, this._head);
      this._openingEdges.add([17, this._sideA, this._head, 0], this._headEdgeA);
      this._openingEdges.add([17, this._sideB, this._head, 0], this._headEdgeB);
      this._addedTags = 3;
      this._createdHead = true;
    }

    if (this._throughBottom) {
      this._sillEdgeA = this._openingEdges.get([17, this._sideA, this._sill, 0]);
      this._sillEdgeB = this._openingEdges.get([17, this._sideB, this._sill, 0]);
    }
    const crossingFace = wall.field(opening.step, `WallRectOpeningGStep.m_OpeningFacesIds@${this._throughBottom ? 0 : 1}`);
    const crossingTag = this._throughBottom ? this._sill : this._head;
    const hasCrossingFace = opening.cut === OpeningCut.Interior;
    if (!wall.matches(crossingFace.valueOffset, crossingFace.valueOffset + 4, intBytes(hasCrossingFace ? crossingTag : -1)))
      throw layout();
    this._edits.push({ start: crossingFace.valueOffset, end: crossingFace.valueOffset + 4, bytes: intBytes(hasCrossingFace ? -1 : crossingTag) });
  }

  rebuild(geometry: Archive, height: HeightInterval, openings: readonly OpeningInterval[], removesCuts: boolean,
    cutters: readonly CutterGeometry[], idWidth: number, baseOffset: number, replay: boolean): Uint8Array {
    return rebuild(this, geometry, height, openings, removesCuts, cutters, idWidth, baseOffset, replay);
  }

  clearCutSteps(openings: Iterable<OpeningInterval>): void {
    for (const opening of openings) {
      const cut = this._wall.field(opening.step, "WallCutoutGStepBase.m_bCutSomething");
      if (!this._wall.matches(cut.valueOffset, cut.valueOffset + 1, new Uint8Array([1])))
        throw layout();
      this._edits.push({ start: cut.valueOffset, end: cut.valueOffset + 1, bytes: new Uint8Array([0]) });
      for (let i = 0; i < 4; i++) {
        const face = this._wall.field(opening.step, `WallRectOpeningGStep.m_OpeningFacesIds@${i}`);
        this._edits.push({ start: face.valueOffset, end: face.valueOffset + 4, bytes: intBytes(-1) });
      }
    }
  }

  apply(topology: Uint8Array, topologyTables: Iterable<{ start: number; end: number }>): Uint8Array {
    if (this._addedTags !== 0) {
      this._edits.push({
        start: this._tableStart, end: this._tableEnd,
        bytes: encode([this._generators.length + this._addedTags, ...this._generators,
          ...Array.from({ length: this._addedTags }, () => this._openingGenerator)]),
      });
      if (this._createdHead)
        this._edits.push(this._openingFaces.replacement());
      this._edits.push(this._openingEdges.replacement());
    }
    let body = this._wall.body;
    let end = body.length;
    const all = [...this._edits, ...[...topologyTables].map((t) => ({ start: t.start, end: t.end, bytes: topology }))];
    // A stable descending sort, as `OrderByDescending`.
    const ordered = all.map((edit, i) => ({ edit, i })).sort((a, b) => b.edit.start - a.edit.start || a.i - b.i).map((e) => e.edit);
    for (const edit of ordered) {
      if (edit.start < 2 || edit.start >= edit.end || edit.end > end)
        throw layout();
      body = ParameterWriter.replaceValue(body, edit.start, edit.end - edit.start, edit.bytes);
      end = edit.start;
    }
    return body;
  }

  generator(tag: number): number {
    if (tag < 0 || tag >= this._generators.length)
      throw layout();
    return this._generators[tag]!;
  }

  allocateEdge(key: Key): number {
    if (this._openingEdges.contains(key))
      return this._openingEdges.get(key);
    const tag = this._generators.length + this._addedTags++;
    this._openingEdges.add(key, tag);
    return tag;
  }
}
