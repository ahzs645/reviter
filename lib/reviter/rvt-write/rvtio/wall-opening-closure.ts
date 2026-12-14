/**
 * Rebuilding a wall solid when a rectangular opening's cut closes, opens or is removed: faces, edges, loops and
 * their projected coordinates.
 *
 * Port of RvtIO `src/RvtIO/Writing/WallOpeningClosure.cs` (MIT, copyright (c) 2026 mahach666; see
 * THIRD-PARTY-NOTICES.md), part of the partial class `OpeningTransition` (see `wall-opening-closure.history.ts`).
 */

import { GeometryArchive, type Node } from "./wall-geometry-archive.ts";
import {
  GeometryCoordinateTolerance,
  layout,
  OpeningCut,
  sameCoordinate,
  type Archive,
  type CutterGeometry,
  type HeightInterval,
  type OpeningInterval,
} from "./wall-height-writer.ts";
import { NetDictionary, type OpeningTransition } from "./wall-opening-closure.history.ts";
import { activateCuts } from "./wall-opening-activation.ts";
import { BoundaryCutEdges, openCut, type Notch } from "./wall-opening-top-cut.ts";

export type Contours = NetDictionary<number, number[][]>;

export function rebuild(t: OpeningTransition, geometry: Archive, height: HeightInterval, openings: readonly OpeningInterval[],
  removesCuts: boolean, cutters: readonly CutterGeometry[], idWidth: number, baseOffset: number, replay: boolean): Uint8Array {
  const archive = new GeometryArchive(geometry);
  const solid = archive.root.target("GGroup.m_subNodes@4");
  let faces = new NetDictionary<number, Face>();
  const sourceEdges = new NetDictionary<number, Node>();
  for (const node of solid.ownedList("GBRep.m_pFaces")) {
    const plane = node.target("Face.m_pSurf");
    if (!faces.tryAdd(tag(node), new Face(node, plane, Frame.read(plane))))
      throw layout();
  }
  for (const node of solid.ownedList("Geometry.m_pEdges"))
    if (!sourceEdges.tryAdd(tag(node), node))
      throw layout();

  if ([...sourceEdges.keys()].some((k) => faces.has(k))
    || (!replay && !removesCuts && cutters.length === 0 && (t._head === t._headEdgeA || t._head === t._headEdgeB
      || (t._throughBottom && (t._sill === t._sillEdgeA || t._sill === t._sillEdgeB)))))
    throw layout();
  for (const face of faces.values())
    readLoops(face, sourceEdges);
  const byNode = new Map<Node, number>();
  for (const [key, face] of faces) {
    if (byNode.has(face.node))
      throw new Error("An item with the same key has already been added.");
    byNode.set(face.node, key);
  }
  const faceTag = (edge: Node, side: number): number => {
    const node = edge.ref(`GEdge.m_pFace@${side}`);
    if (node === null)
      return -1;
    const found = byNode.get(node);
    if (found === undefined)
      throw layout();
    return found;
  };
  let edges = new NetDictionary<number, Edge>();
  for (const [key, node] of sourceEdges) {
    const a = faceTag(node, 0);
    const b = faceTag(node, 1);
    if (a === b || node.integer("GEdge.m_interiorEdgePnts#") !== 0)
      throw layout();
    const segment = a >= 0 ? index(faces, a).frame.worldEdge(node, 0) : index(faces, b).frame.worldEdge(node, 1);
    if (a >= 0 && b >= 0 && !segment.matches(index(faces, b).frame.worldEdge(node, 1)))
      throw layout();
    edges.add(key, new Edge(node, a, b, segment));
  }

  if (replay || cutters.length !== 0) {
    if (replay) {
      const cutGenerators = new Set(openings.map((o) => t._wall.int32(o.step, "GeomGenerator.m_id")));
      if (cutGenerators.size !== openings.length || cutGenerators.has(t._baseGenerator) || [...cutGenerators].some((g) => g <= 0))
        throw layout();
      faces = NetDictionary.from([...faces].filter(([k]) => !cutGenerators.has(t.generator(k))));
      edges = NetDictionary.from([...edges].filter(([k]) => !cutGenerators.has(t.generator(k))));
      const contours = uncutContours(t, faces, edges, t._boundary);
      if (faces.size !== 6 || edges.size !== 12 || contours.size !== 6)
        throw layout();
      for (const [key, loops] of contours) {
        const face = find(faces, key);
        face.contours.length = 0;
        face.contours.push(...loops);
      }
    }
    edges = activateCuts(t, faces, edges, cutters, height, idWidth, baseOffset, replay && t._throughBottom);
  } else if (removesCuts) {
    const removedOpenings = openings.filter((o) => o.cut !== o.destination);
    const removed = new Set(removedOpenings.map((o) => t._wall.int32(o.step, "GeomGenerator.m_id")));
    if (removed.has(t._baseGenerator) || removed.has(0) || removed.size !== removedOpenings.length)
      throw layout();
    faces = NetDictionary.from([...faces].filter(([k]) => !removed.has(t.generator(k))));
    edges = NetDictionary.from([...edges].filter(([k]) => !removed.has(t.generator(k))));
    const restoresRoof = openings.some((o) => o.cut === OpeningCut.ThroughTop);
    const restoresFloor = openings.some((o) => o.cut === OpeningCut.ThroughBottom);
    if (restoresRoof && restoresFloor)
      throw layout();
    const boundary = restoresFloor ? t._baseFaces.get([3, 2, -1, 0]) : restoresRoof ? t._roof : null;
    rebuildSolid(t, faces, edges, uncutContours(t, faces, edges, boundary));
  } else if (t._opening.cut === OpeningCut.Interior) {
    const contours: Contours = NetDictionary.from([...faces].filter(([, f]) => f.loops.length !== 0).map(([k, f]) => [k, f.contours] as const));
    const notch: Notch = {
      opening: t._opening, edges: t._openingEdges,
      crossingFace: t._throughBottom ? t._sill : t._head,
      crossingEdgeA: t._throughBottom ? t._sillEdgeA : t._headEdgeA,
      crossingEdgeB: t._throughBottom ? t._sillEdgeB : t._headEdgeB,
      oppositeFace: t._throughBottom ? t._head : t._sill,
      left: t._left, right: t._right,
      back: t._openingFaces.get([5, 2, -1, 0]), front: t._openingFaces.get([5, 9, -1, 0]),
    };
    const topCut = new BoundaryCutEdges();
    edges = openCut(t, faces, edges, contours, topCut, height, notch, (key) => t.allocateEdge(key));
    if (t._addedTags !== 0 && t._addedTags !== 20)
      throw layout();
    rebuildSolid(t, faces, edges, contours, topCut);
  } else {
    edges = closeCut(t, faces, edges, height);
    rebuildSolid(t, faces, edges, newClosedContours(t, faces, openings.length));
  }
  solid.replaceOwnedList("GBRep.m_pFaces", [...faces.values()].map((f) => f.node));
  solid.replaceOwnedList("Geometry.m_pEdges", [...edges.values()].map((e) => e.node));
  return archive.build();
}

/** A dictionary indexer: a missing key is an exception, not a layout refusal. */
function index<V>(entries: { get(key: number): V | undefined }, key: number): V {
  const found = entries.get(key);
  if (found === undefined)
    throw new Error(`The given key '${key}' was not present in the dictionary.`);
  return found;
}

function uncutContours(t: OpeningTransition, faces: NetDictionary<number, Face>, edges: NetDictionary<number, Edge>,
  boundary: number | null): Contours {
  const baseFaceTags = t._baseFaces.tags, baseEdgeTags = t._baseEdges.tags;
  if (!setEquals(new Set([...faces.keys()].filter((k) => t.generator(k) === t._baseGenerator)), baseFaceTags)
    || !setEquals(new Set([...edges.keys()].filter((k) => t.generator(k) === t._baseGenerator)), baseEdgeTags)
    || baseFaceTags.length !== 6 || baseEdgeTags.length !== 12)
    throw layout();

  const contours: Contours = new NetDictionary();
  for (const [key, face] of faces) {
    if (face.contours.length === 0) {
      if (t.generator(key) === t._baseGenerator)
        throw layout();
      continue;
    }

    if (key === boundary) {
      contours.add(key, [key === t._roof ? baseRoofOutline(t) : baseFloorOutline(t)]);
      continue;
    }

    const restoreSide = boundary !== null && (key === t._sideA || key === t._sideB);
    const kept: number[][] = [];
    if (restoreSide)
      kept.push(baseSideOutline(t, key === t._sideA ? 0 : 1));
    for (const loop of face.contours.slice(restoreSide ? 1 : 0)) {
      const retained = loop.filter((e) => edges.has(e)).length;
      if (retained === loop.length)
        kept.push(loop);
      else if (retained !== 0)
        throw layout();
    }
    if (kept.length === 0)
      throw layout();
    contours.add(key, kept);
  }
  return contours;
}

function closeCut(t: OpeningTransition, faces: NetDictionary<number, Face>, source: NetDictionary<number, Edge>,
  height: HeightInterval): NetDictionary<number, Edge> {
  const missing = t._throughBottom ? t._sill : t._head;
  const edgeA = t._throughBottom ? t._sillEdgeA : t._headEdgeA;
  const edgeB = t._throughBottom ? t._sillEdgeB : t._headEdgeB;
  const opposite = t._throughBottom ? t._head : t._sill;
  const retainedElevation = t._throughBottom ? t._opening.top : t._opening.bottom;
  const restoredElevation = t._throughBottom ? t._opening.bottom : t._opening.top;
  const boundary = t._throughBottom ? height.newBase : height.newTop;
  if ([missing, edgeA, edgeB].some((k) => faces.has(k) || source.has(k)))
    throw layout();
  const retained = find(faces, opposite);
  if (retained.loops.length !== 1 || !sameCoordinate(retained.frame.origin.z, retainedElevation)
    || retained.frame.x.z !== 0 || retained.frame.y.z !== 0)
    throw layout();
  faces.add(missing, createOpeningFace(retained, retained.loops[0]!, missing, restoredElevation));

  // Retain split edges in history so a later regeneration can reuse their tags.
  const separated = new Set(t._openingEdges.selectTags((k) => k[0] === 4 || (k[0] === 17 && k[1] === t._boundary)));
  const borderKinds = t._throughBottom ? [4, 7, 11, 15] : [3, 6, 10, 14];
  const border = new Set(borderKinds.map((k) => t._openingEdges.get([3, k, -1, -1])));
  const reveal = revealSides(t);
  const edges = new NetDictionary<number, Edge>();
  for (const [key, original] of source) {
    if (separated.has(key))
      continue;
    let edge = original;
    if (edge.a < 0 || edge.b < 0) {
      if (!border.delete(key))
        throw layout();
      edge.node.setOpeningBorderActive(true);
      edge = edge.with({ a: missing, b: edge.a >= 0 ? edge.a : edge.b });
    } else if (reveal.delete(key)) {
      if (sameCoordinate(edge.segment.first.z, boundary) === sameCoordinate(edge.segment.last.z, boundary))
        throw layout();
      edge = edge.with({ segment: edge.segment.moveZ(boundary, restoredElevation) });
    } else if (t.generator(key) !== t._baseGenerator
      && (sameCoordinate(edge.segment.first.z, boundary) || sameCoordinate(edge.segment.last.z, boundary)))
      throw layout();
    edges.add(key, edge);
  }
  if (border.size !== 0 || reveal.size !== 0)
    throw layout();
  const insertSideEdge = (face: number, key: number) => {
    const template = find(edges, sideEdge(t, face, opposite));
    if (template.a !== face || template.b !== opposite)
      throw layout();
    const node = template.node.clone();
    node.setTag(key);
    edges.add(key, new Edge(node, face, missing,
      new Segment(template.segment.last.withZ(restoredElevation), template.segment.first.withZ(restoredElevation))));
  };
  insertSideEdge(t._sideA, edgeA);
  insertSideEdge(t._sideB, edgeB);
  return edges;
}

export function rebuildSolid(t: OpeningTransition, faces: NetDictionary<number, Face>, edges: NetDictionary<number, Edge>,
  loops: Contours, topCut: BoundaryCutEdges | null = null): void {
  const physicalEdges = new Set<string>();
  for (const [key, edge] of edges) {
    for (let side = 0; side < 2; side++) {
      const faceTag = edge.incident(side);
      const face = faceTag < 0 ? null : find(faces, faceTag);
      let frame = face?.frame ?? null;
      if (frame === null) {
        const head = topCut !== null ? topCut.unfaced.get(key) : undefined;
        if (head === undefined)
          throw layout();
        frame = head;
      }
      edge.node.setWeak(`GEdge.m_pFace@${side}`, face?.node ?? null);
      edge.node.setWeak(`GEdge.m_prev@${side}`, null);
      edge.node.setWeak(`GEdge.m_next@${side}`, null);
      const { first, last } = edge.segment;
      const uv1 = frame.project(first);
      const uv2 = frame.project(last);
      if (!frame.world(uv1).near(first) || !frame.world(uv2).near(last) || first.near(last))
        throw layout();
      edge.node.setPair(`EdgePnt.uv@${side}/0`, uv1.u, uv2.u);
      edge.node.setPair(`EdgePnt.uv@${side}/1`, uv1.v, uv2.v);
      if (topCut?.inactive.has(key) !== true && loops.has(faceTag) && loops.has(edge.incident(1 - side)))
        physicalEdges.add(`${key},${side}`);
    }
  }

  const sideLength = 4 * index(loops, t._boundary).length;
  for (const [key, contours] of loops) {
    const face = find(faces, key);
    const nodes = contours.map((_, i) => {
      if (i < face.loops.length)
        return face.loops[i]!;
      if (face.loops.length === 0)
        throw new RangeError("Index was out of range.");
      return face.loops[0]!.clone();
    });
    if (nodes.length === 0)
      throw new RangeError("Index was outside the bounds of the array.");
    face.node.setOwned("GFace.m_pFirstLoop", nodes[0]!);
    const allPoints: Uv[] = [];
    for (let i = 0; i < contours.length; i++) {
      const contour = contours[i]!;
      const loop = nodes[i]!;
      const expectedLength = i === 0 && (key === t._sideA || key === t._sideB) ? sideLength : 4;
      if (contour.length !== expectedLength)
        throw layout();
      loop.setOwned("GEdgeLoop.m_nextLoop", i + 1 === nodes.length ? null : nodes[i + 1]!);
      loop.setWeak("GEdgeLoop.m_pFace", face.node);
      loop.setWeak("GEdgeLoop.m_next", find(edges, contour[0]!).node);
      loop.setWeak("GEdgeLoop.m_prev", find(edges, contour[contour.length - 1]!).node);
      const points: Uv[] = [];
      for (let j = 0; j < contour.length; j++) {
        const edgeTag = contour[j]!;
        const edge = find(edges, edgeTag);
        const side = edge.side(key);
        const previous = find(edges, contour[(j + contour.length - 1) % contour.length]!);
        const next = find(edges, contour[(j + 1) % contour.length]!);
        if (!physicalEdges.delete(`${edgeTag},${side}`) || !edge.segment.connects(previous.segment, next.segment))
          throw layout();
        edge.node.setWeak(`GEdge.m_prev@${side}`, j === 0 ? loop : previous.node);
        edge.node.setWeak(`GEdge.m_next@${side}`, j + 1 === contour.length ? loop : next.node);
        points.push(face.frame.project(edge.segment.first));
        points.push(face.frame.project(edge.segment.last));
      }
      setEnvelope(loop, points);
      allPoints.push(...points);
    }
    setEnvelope(face.plane, allPoints);
  }
  if (physicalEdges.size !== 0)
    throw layout();
}

export function find<T>(entries: { get(key: number): T | undefined }, key: number): T {
  const result = entries.get(key);
  if (result === undefined)
    throw layout();
  return result;
}

function revealSides(t: OpeningTransition): Set<number> {
  return new Set([sideEdge(t, t._sideA, t._left), sideEdge(t, t._sideA, t._right),
    sideEdge(t, t._sideB, t._left), sideEdge(t, t._sideB, t._right)]);
}

function createOpeningFace(retained: Face, retainedLoop: Node, key: number, elevation: number): Face {
  const node = retained.node.clone();
  const plane = retained.plane.clone();
  const filling = retained.node.target("GFace.m_pGFilling").clone();
  const loop = retainedLoop.clone();
  node.setTag(key);
  node.setOwned("Face.m_pSurf", plane);
  node.setOwned("GFace.m_pGFilling", filling);
  node.setOwned("GFace.m_pFirstLoop", loop);
  filling.setWeak("GFilling.m_pGFace", node);
  filling.setReal("FillPatternPlacer.m_origin@0", -filling.real("FillPatternPlacer.m_origin@0"));
  filling.setReal("FillPatternPlacer.m_dir@0", -filling.real("FillPatternPlacer.m_dir@0"));
  const frame = new Frame(retained.frame.origin.withZ(elevation), retained.frame.x.scale(-1), retained.frame.y);
  plane.setReal("Plane.m_origin@2", elevation);
  plane.setReal("Plane.m_xVec@0", frame.x.x);
  plane.setReal("Plane.m_xVec@1", frame.x.y);
  return new Face(node, plane, frame, [loop]);
}

function readLoops(face: Face, sourceEdges: NetDictionary<number, Node>): void {
  let loop = face.node.ref("GFace.m_pFirstLoop");
  while (loop !== null) {
    if (face.loops.includes(loop) || loop.ref("GEdgeLoop.m_pFace") !== face.node)
      throw layout();
    face.loops.push(loop);
    let edge = loop.target("GEdgeLoop.m_next");
    const contour: number[] = [];
    while (edge !== loop) {
      const edgeTag = tag(edge);
      if (contour.includes(edgeTag) || sourceEdges.get(edgeTag) !== edge)
        throw layout();
      contour.push(edgeTag);
      const side = edge.ref("GEdge.m_pFace@0") === face.node ? 0 : 1;
      if (edge.ref(`GEdge.m_pFace@${side}`) !== face.node)
        throw layout();
      edge = edge.target(`GEdge.m_next@${side}`);
    }
    face.contours.push(contour);
    loop = loop.ref("GEdgeLoop.m_nextLoop");
  }
}

function newClosedContours(t: OpeningTransition, faces: NetDictionary<number, Face>, openingCount: number): Contours {
  // Base wall and opening history keys name the edges, including currently untrimmed edges.
  const cutEdge = (kind: number) => t._openingEdges.get([3, kind, -1, -1]);
  const leftHead = cutEdge(6), rightHead = cutEdge(14);
  const aLeft = sideEdge(t, t._sideA, t._left), bLeft = sideEdge(t, t._sideB, t._left);
  const aRight = sideEdge(t, t._sideA, t._right), bRight = sideEdge(t, t._sideB, t._right);
  const contours: Contours = NetDictionary.from([...faces].filter(([, f]) => f.loops.length !== 0).map(([k, f]) => [k, f.contours] as const));
  if (![t._sideA, t._sideB, t._roof, t._left, t._right, t._head].every((k) => contours.has(k)))
    throw layout();
  const sideContours = (side: number, outside: number[], hole: number[]): number[][] =>
    [outside, ...orderByMin([...index(contours, side).slice(1), hole])];
  contours.set(t._sideA, sideContours(t._sideA, baseSideOutline(t, 0),
    [sideEdge(t, t._sideA, t._sill), aLeft, t._headEdgeA, aRight]));
  contours.set(t._sideB, sideContours(t._sideB, baseSideOutline(t, 1),
    [sideEdge(t, t._sideB, t._sill), bRight, t._headEdgeB, bLeft]));
  contours.set(t._boundary, [t._throughBottom ? baseFloorOutline(t) : baseRoofOutline(t)]);
  contours.set(t._left, [[leftHead, aLeft, cutEdge(7), bLeft]]);
  contours.set(t._right, [[rightHead, bRight, cutEdge(15), aRight]]);
  contours.set(t._head, [[leftHead, t._headEdgeB, rightHead, t._headEdgeA]]);
  if (t._throughBottom)
    contours.set(t._sill, [[cutEdge(15), t._sillEdgeB, cutEdge(7), t._sillEdgeA]]);
  for (const [key, loops] of contours)
    if (loops.length !== (key === t._sideA || key === t._sideB ? openingCount + 1 : 1))
      throw layout();
  return contours;
}

/** `OrderBy(loop => loop.Min())`, a stable sort. */
export function orderByMin(loops: readonly number[][]): number[][] {
  const min = (loop: readonly number[]) => {
    if (loop.length === 0)
      throw new Error("Sequence contains no elements");
    return Math.min(...loop);
  };
  return loops.map((loop, i) => ({ loop, i, key: min(loop) }))
    .sort((a, b) => a.key - b.key || a.i - b.i).map((e) => e.loop);
}

export function baseSideOutline(t: OpeningTransition, side: number): number[] {
  return [baseSideEdge(t, 2, side), baseSideEdge(t, 1 - side, side), baseSideEdge(t, 3, side), baseSideEdge(t, side, side)];
}

export function baseRoofOutline(t: OpeningTransition): number[] {
  return [baseSideEdge(t, 3, 0), t._baseEdges.get([2, 1, 3, -1]), baseSideEdge(t, 3, 1), t._baseEdges.get([2, 3, 0, -1])];
}

export function baseFloorOutline(t: OpeningTransition): number[] {
  return [baseSideEdge(t, 2, 0), t._baseEdges.get([2, 0, 2, -1]), baseSideEdge(t, 2, 1), t._baseEdges.get([2, 2, 1, -1])];
}

export function baseSideEdge(t: OpeningTransition, end: number, side: number): number {
  return t._baseEdges.get([1, end, side, -1]);
}

export function sideEdge(t: OpeningTransition, side: number, face: number): number {
  return t._openingEdges.get([17, side, face, 0]);
}

export function tag(node: Node): number {
  const value = node.integer("GInfo.m_tag");
  if (!(value > 0 && value < 2147483647))
    throw layout();
  return value;
}

function setEnvelope(node: Node, points: readonly Uv[]): void {
  if (points.length === 0)
    throw new Error("Sequence contains no elements");
  node.setReal("Envelope.m_corners@0/0", Math.min(...points.map((p) => p.u)));
  node.setReal("Envelope.m_corners@0/1", Math.min(...points.map((p) => p.v)));
  node.setReal("Envelope.m_corners@1/0", Math.max(...points.map((p) => p.u)));
  node.setReal("Envelope.m_corners@1/1", Math.max(...points.map((p) => p.v)));
}

function setEquals(set: ReadonlySet<number>, other: readonly number[]): boolean {
  const second = new Set(other);
  return set.size === second.size && [...set].every((v) => second.has(v));
}

export class Face {
  readonly node: Node;
  readonly plane: Node;
  readonly frame: Frame;
  readonly loops: Node[];
  readonly contours: number[][] = [];

  constructor(node: Node, plane: Node, frame: Frame, loops: Node[] = []) {
    this.node = node;
    this.plane = plane;
    this.frame = frame;
    this.loops = loops;
  }
}

export class Edge {
  readonly node: Node;
  readonly a: number;
  readonly b: number;
  readonly segment: Segment;

  constructor(node: Node, a: number, b: number, segment: Segment) {
    this.node = node;
    this.a = a;
    this.b = b;
    this.segment = segment;
  }

  /** `edge with { ... }`. */
  with(changes: Partial<{ node: Node; a: number; b: number; segment: Segment }>): Edge {
    return new Edge(changes.node ?? this.node, changes.a ?? this.a, changes.b ?? this.b, changes.segment ?? this.segment);
  }

  incident(side: number): number {
    return side === 0 ? this.a : this.b;
  }

  side(face: number): number {
    if (this.a === face)
      return 0;
    if (this.b === face)
      return 1;
    throw layout();
  }
}

export type Uv = { readonly u: number; readonly v: number };

export class Point {
  readonly x: number;
  readonly y: number;
  readonly z: number;

  constructor(x: number, y: number, z: number) {
    this.x = x;
    this.y = y;
    this.z = z;
  }

  dot(p: Point): number {
    return this.x * p.x + this.y * p.y + this.z * p.z;
  }
  plus(p: Point): Point {
    return new Point(this.x + p.x, this.y + p.y, this.z + p.z);
  }
  minus(p: Point): Point {
    return new Point(this.x - p.x, this.y - p.y, this.z - p.z);
  }
  scale(s: number): Point {
    return new Point(this.x * s, this.y * s, this.z * s);
  }
  withZ(z: number): Point {
    return new Point(this.x, this.y, z);
  }
  // The topology is determined by semantic tags. This bound checks the floating-point plane projections.
  near(p: Point): boolean {
    return Math.abs(this.x - p.x) < GeometryCoordinateTolerance
      && Math.abs(this.y - p.y) < GeometryCoordinateTolerance && Math.abs(this.z - p.z) < GeometryCoordinateTolerance;
  }
}

export class Segment {
  readonly first: Point;
  readonly last: Point;

  constructor(first: Point, last: Point) {
    this.first = first;
    this.last = last;
  }

  matches(other: Segment): boolean {
    return this.first.near(other.first) && this.last.near(other.last);
  }
  moveZ(from: number, to: number): Segment {
    return new Segment(sameCoordinate(this.first.z, from) ? this.first.withZ(to) : this.first,
      sameCoordinate(this.last.z, from) ? this.last.withZ(to) : this.last);
  }
  connects(previous: Segment, next: Segment): boolean {
    return (previous.contains(this.first) && next.contains(this.last) && !previous.contains(this.last) && !next.contains(this.first))
      || (previous.contains(this.last) && next.contains(this.first) && !previous.contains(this.first) && !next.contains(this.last));
  }
  private contains(p: Point): boolean {
    return this.first.near(p) || this.last.near(p);
  }
}

export class Frame {
  readonly origin: Point;
  readonly x: Point;
  readonly y: Point;

  constructor(origin: Point, x: Point, y: Point) {
    this.origin = origin;
    this.x = x;
    this.y = y;
  }

  static read(node: Node): Frame {
    const readPoint = (field: string) => new Point(node.real(field + "@0"), node.real(field + "@1"), node.real(field + "@2"));
    return new Frame(readPoint("Plane.m_origin"), readPoint("Plane.m_xVec"), readPoint("Plane.m_yVec"));
  }

  world(uv: Uv): Point {
    return new Point(this.origin.x + this.x.x * uv.u + this.y.x * uv.v,
      this.origin.y + this.x.y * uv.u + this.y.y * uv.v, this.origin.z + this.x.z * uv.u + this.y.z * uv.v);
  }

  worldEdge(edge: Node, side: number): Segment {
    const u = edge.pair(`EdgePnt.uv@${side}/0`);
    const v = edge.pair(`EdgePnt.uv@${side}/1`);
    return new Segment(this.world({ u: u.first, v: v.first }), this.world({ u: u.last, v: v.last }));
  }

  project(point: Point): Uv {
    const relative = point.minus(this.origin);
    return { u: relative.dot(this.x), v: relative.dot(this.y) };
  }
}
