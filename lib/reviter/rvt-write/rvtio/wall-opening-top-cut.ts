/**
 * Opening a notch: a rectangular opening's cut crossing the wall's top (or base), which splits the wall's
 * boundary face and side outlines.
 *
 * Port of RvtIO `src/RvtIO/Writing/WallOpeningTopCut.cs` (MIT, copyright (c) 2026 mahach666; see
 * THIRD-PARTY-NOTICES.md), part of the partial class `OpeningTransition` (see `wall-opening-closure.history.ts`).
 */

import { layout, OpeningCut, sameCoordinate, type HeightInterval, type OpeningInterval } from "./wall-height-writer.ts";
import { NetDictionary, type History, type Key, type OpeningTransition } from "./wall-opening-closure.history.ts";
import { Edge, find, Point, Segment, type Contours, type Face, type Frame } from "./wall-opening-closure.ts";

export class BoundaryCutEdges {
  readonly inactive = new Set<number>();
  readonly unfaced = new Map<number, Frame>();
}

export type Notch = {
  opening: OpeningInterval;
  edges: History;
  crossingFace: number;
  crossingEdgeA: number;
  crossingEdgeB: number;
  oppositeFace: number;
  left: number;
  right: number;
  back: number;
  front: number;
};

export function openCut(t: OpeningTransition, faces: NetDictionary<number, Face>, source: NetDictionary<number, Edge>,
  contours: Contours, topCut: BoundaryCutEdges, height: HeightInterval, notch: Notch,
  allocate: (key: Key, roofSplit: boolean) => number): NetDictionary<number, Edge> {
  const crossingFace = find(faces, notch.crossingFace);
  const back = notch.back;
  const front = notch.front;
  const contact = notch.opening.destination === OpeningCut.AtHead || notch.opening.destination === OpeningCut.AtBaseSill;
  const crossing = t._throughBottom ? notch.opening.bottom : notch.opening.top;
  const boundary = t._throughBottom ? height.newBase : height.newTop;
  if (crossingFace.loops.length !== (contact ? 0 : 1) || !sameCoordinate(crossingFace.frame.origin.z, crossing)
    || crossingFace.frame.x.z !== 0 || crossingFace.frame.y.z !== 0
    || find(faces, back).loops.length !== 0 || find(faces, front).loops.length !== 0)
    throw layout();

  const axisFace = t._wall.target(-1, "VWall.m_pRefFaces@0", "Face");
  const axisPlane = t._wall.target(axisFace, "Face.m_pSurf", "Plane");
  const vector = (field: string) => new Point(t._wall.real(axisPlane, field + "@0"), t._wall.real(axisPlane, field + "@1"),
    t._wall.real(axisPlane, field + "@2"));
  const origin = vector("Plane.m_origin");
  const axis = vector("Plane.m_xVec");
  const station = (p: Point) => p.minus(origin).dot(axis);

  const orientForStation = (segment: Segment): Segment =>
    t._throughBottom ? new Segment(segment.last, segment.first) : segment;
  const sideEdge = (side: number, face: number) => notch.edges.get([17, side, face, 0]);

  const edgeA = find(source, notch.crossingEdgeA);
  const edgeB = find(source, notch.crossingEdgeB);
  const { first: aLeft, last: aRight } = orientForStation(edgeA.segment);
  const { first: bRight, last: bLeft } = orientForStation(edgeB.segment);
  if (edgeA.a !== t._sideA || edgeB.a !== t._sideB || edgeA.b !== notch.crossingFace || edgeB.b !== notch.crossingFace
    || Math.abs(station(aLeft) - notch.opening.left) >= 1e-9 || Math.abs(station(bLeft) - notch.opening.left) >= 1e-9
    || Math.abs(station(aRight) - notch.opening.right) >= 1e-9 || Math.abs(station(bRight) - notch.opening.right) >= 1e-9
    || ![aLeft, aRight, bLeft, bRight].every((p) => sameCoordinate(p.z, crossing)))
    throw layout();

  const cutterEdge = (kind: number) => notch.edges.get([3, kind, -1, -1]);
  type Border = { face: number; segment: Segment };
  const borderEdges = new Map<number, Border>();
  const setBorder = (key: number, value: Border) => borderEdges.set(key, value);
  if (t._throughBottom) {
    setBorder(cutterEdge(4), { face: back, segment: new Segment(bLeft, bRight) });
    setBorder(cutterEdge(7), { face: notch.left, segment: new Segment(aLeft, bLeft) });
    setBorder(cutterEdge(11), { face: front, segment: new Segment(aRight, aLeft) });
    setBorder(cutterEdge(15), { face: notch.right, segment: new Segment(bRight, aRight) });
  } else {
    setBorder(cutterEdge(3), { face: back, segment: new Segment(bRight, bLeft) });
    setBorder(cutterEdge(6), { face: notch.left, segment: new Segment(bLeft, aLeft) });
    setBorder(cutterEdge(10), { face: front, segment: new Segment(aLeft, aRight) });
    setBorder(cutterEdge(14), { face: notch.right, segment: new Segment(aRight, bRight) });
  }
  const revealSides = new Set([sideEdge(t._sideA, notch.left), sideEdge(t._sideA, notch.right),
    sideEdge(t._sideB, notch.left), sideEdge(t._sideB, notch.right)]);
  const edges = new NetDictionary<number, Edge>();
  for (const [key, original] of source) {
    if (!contact && (key === notch.crossingEdgeA || key === notch.crossingEdgeB))
      continue;
    let edge = original;
    const border = borderEdges.get(key);
    if (contact && (edge.a === notch.crossingFace || edge.b === notch.crossingFace)) {
      if (!borderEdges.delete(key) && key !== notch.crossingEdgeA && key !== notch.crossingEdgeB)
        throw layout();
      if (t._throughBottom && key === notch.crossingEdgeA)
        edge = edge.with({ segment: new Segment(aLeft, aRight) });
    } else if (border !== undefined) {
      borderEdges.delete(key);
      if (!((edge.a === notch.crossingFace && edge.b === border.face) || (edge.b === notch.crossingFace && edge.a === border.face))
        || (!edge.segment.matches(border.segment) && !edge.segment.matches(new Segment(border.segment.last, border.segment.first))))
        throw layout();
      edge.node.setOpeningBorderActive(false);
      edge = edge.with({ a: border.face, b: -1, segment: border.segment });
      if (topCut.unfaced.has(key))
        throw layout();
      topCut.unfaced.set(key, crossingFace.frame);
    } else if (edge.a === notch.crossingFace || edge.b === notch.crossingFace
      || ((edge.a < 0 || edge.b < 0) && !topCut.unfaced.has(key)))
      throw layout();
    else if (revealSides.delete(key)) {
      if (sameCoordinate(edge.segment.first.z, crossing) === sameCoordinate(edge.segment.last.z, crossing))
        throw layout();
      edge = edge.with({ segment: edge.segment.moveZ(crossing, boundary) });
    }
    edges.add(key, edge);
  }
  if (borderEdges.size !== 0 || revealSides.size !== 0 || (!contact && !faces.remove(notch.crossingFace)))
    throw layout();

  // `Only(entries.Where(match))`: lazily, as `Take(2)` stops at the second match.
  const only = (entries: readonly number[], match: (key: number) => boolean): number => {
    const found: number[] = [];
    for (const entry of entries) {
      if (!match(entry))
        continue;
      found.push(entry);
      if (found.length === 2)
        break;
    }
    if (found.length !== 1)
      throw layout();
    return found[0]!;
  };
  const oppositeBoundaryFace = (key: number): number => {
    const edge = find(edges, key);
    return edge.incident(1 - edge.side(t._boundary));
  };
  const endAt = (boundaryEdges: readonly number[], a: Point, b: Point): number => only(boundaryEdges, (key) =>
    find(edges, key).segment.matches(new Segment(a, b)) || find(edges, key).segment.matches(new Segment(b, a)));

  const wallBoundary = contours.get(t._boundary);
  if (wallBoundary === undefined)
    throw new Error(`The given key '${t._boundary}' was not present in the dictionary.`);
  let boundaryA = 0, boundaryB = 0, leftEnd = 0, rightEnd = 0, boundaryLoop = -1;
  for (let i = 0; i < wallBoundary.length; i++) {
    const loop = wallBoundary[i]!;
    const a = only(loop, (key) => oppositeBoundaryFace(key) === t._sideA);
    const b = only(loop, (key) => oppositeBoundaryFace(key) === t._sideB);
    const segmentA = find(edges, a).segment;
    const segmentB = find(edges, b).segment;
    const { first: aHigh, last: aLow } = orientForStation(segmentA);
    const { first: bLow, last: bHigh } = orientForStation(segmentB);
    if (station(aLow) >= notch.opening.left || station(aHigh) <= notch.opening.right
      || station(bLow) >= notch.opening.left || station(bHigh) <= notch.opening.right)
      continue;
    if (boundaryLoop !== -1 || loop.length !== 4 || topCut.inactive.has(a) || topCut.inactive.has(b))
      throw layout();
    boundaryLoop = i;
    boundaryA = a;
    boundaryB = b;
    leftEnd = endAt(loop, aLow, bLow);
    rightEnd = endAt(loop, aHigh, bHigh);
  }
  if (boundaryLoop === -1 || leftEnd === rightEnd)
    throw layout();

  const addEdge = (key: Key, template: Edge): number => {
    const added = allocate(key, key[0] === 4 && (template.a === t._boundary || template.b === t._boundary));
    if (source.has(added) || faces.has(added) || added === notch.crossingFace)
      throw layout();
    const edge = template.node.clone();
    edge.setTag(added);
    if (!edges.tryAdd(added, template.with({ node: edge })))
      throw layout();
    return added;
  };
  const split = (parent: number, coordinate: (p: Point) => number, position: number, z: number): [number, number] => {
    const edge = find(edges, parent);
    const { first, last } = edge.segment;
    const a = coordinate(first), b = coordinate(last);
    if (position <= Math.min(a, b) || position >= Math.max(a, b))
      throw layout();
    const ratio = (position - a) / (b - a);
    const middle = first.plus(last.minus(first).scale(ratio)).withZ(z);
    return [addEdge([4, parent, 0, -1], edge.with({ segment: new Segment(first, middle) })),
      addEdge([4, parent, 1, -1], edge.with({ segment: new Segment(middle, last) }))];
  };
  const boundaryEdge = (face: number, start: Point, end: Point): number => addEdge([17, t._boundary, face, 0],
    new Edge(find(edges, boundaryA).node, t._boundary, face, new Segment(start.withZ(boundary), end.withZ(boundary))));

  // Both boundary faces split the wall sides left to right, with opposite edge directions.
  let [aFirst, aSecond] = split(boundaryA, station, notch.opening.left, boundary);
  const [aRest, aStart] = t._throughBottom ? [aSecond, aFirst] : [aFirst, aSecond];
  if (!contact)
    split(cutterEdge(12), (p) => p.z, boundary, boundary);
  [aFirst, aSecond] = split(aRest, station, notch.opening.right, boundary);
  const [aEnd, aGap] = t._throughBottom ? [aSecond, aFirst] : [aFirst, aSecond];
  if (!contact)
    split(cutterEdge(16), (p) => p.z, boundary, boundary);
  let [bFirst, bSecond] = split(boundaryB, station, notch.opening.left, boundary);
  const [bStart, bRest] = t._throughBottom ? [bSecond, bFirst] : [bFirst, bSecond];
  if (!contact)
    split(cutterEdge(8), (p) => p.z, boundary, boundary);
  [bFirst, bSecond] = split(bRest, station, notch.opening.right, boundary);
  const [bGap, bEnd] = t._throughBottom ? [bSecond, bFirst] : [bFirst, bSecond];
  if (!contact)
    split(cutterEdge(17), (p) => p.z, boundary, boundary);

  boundaryEdge(back, bLeft, bRight);
  const leftBoundary = t._throughBottom ? boundaryEdge(notch.left, bLeft, aLeft) : boundaryEdge(notch.left, aLeft, bLeft);
  boundaryEdge(front, aLeft, aRight);
  const rightBoundary = t._throughBottom ? boundaryEdge(notch.right, aRight, bRight) : boundaryEdge(notch.right, bRight, aRight);
  if (edges.size !== source.size + (contact ? 12 : 18) || [...faces.values()].filter((f) => f.loops.length !== 0).length < 9)
    throw layout();

  const al = sideEdge(t._sideA, notch.left), ar = sideEdge(t._sideA, notch.right);
  const bl = sideEdge(t._sideB, notch.left), br = sideEdge(t._sideB, notch.right);
  const oppositeA = sideEdge(t._sideA, notch.oppositeFace), oppositeB = sideEdge(t._sideB, notch.oppositeFace);
  if (!contact && !contours.remove(notch.crossingFace))
    throw layout();
  const sideContours = (side: number, parent: number, insert: number[], removed: ReadonlySet<number>): number[][] => {
    const loops = contours.get(side);
    if (loops === undefined || loops.length < 2 || loops[0]!.filter((key) => key === parent).length !== 1)
      throw layout();
    const remainder = loops.slice(1).filter((loop) => !setEquals(removed, loop));
    if (remainder.length !== loops.length - 2)
      throw layout();
    const exterior = loops[0]!.flatMap((key) => (key === parent ? insert : [key]));
    return [exterior, ...remainder];
  };
  contours.set(t._sideA, sideContours(t._sideA, boundaryA,
    t._throughBottom ? [aStart, al, oppositeA, ar, aEnd] : [aEnd, ar, oppositeA, al, aStart],
    new Set([notch.crossingEdgeA, al, ar, oppositeA])));
  contours.set(t._sideB, sideContours(t._sideB, boundaryB,
    t._throughBottom ? [bEnd, br, oppositeB, bl, bStart] : [bStart, bl, oppositeB, br, bEnd],
    new Set([notch.crossingEdgeB, bl, br, oppositeB])));
  wallBoundary[boundaryLoop] = t._throughBottom ? [rightEnd, aEnd, rightBoundary, bEnd] : [rightEnd, bEnd, rightBoundary, aEnd];
  wallBoundary.push(t._throughBottom ? [leftEnd, bStart, leftBoundary, aStart] : [leftEnd, aStart, leftBoundary, bStart]);
  contours.set(notch.left, [t._throughBottom ? [cutterEdge(6), al, leftBoundary, bl] : [cutterEdge(7), bl, leftBoundary, al]]);
  contours.set(notch.right, [t._throughBottom ? [cutterEdge(14), br, rightBoundary, ar] : [cutterEdge(15), ar, rightBoundary, br]]);
  for (const key of [boundaryA, boundaryB, aRest, aGap, bRest, bGap])
    topCut.inactive.add(key);
  return edges;
}

function setEquals(set: ReadonlySet<number>, other: readonly number[]): boolean {
  const second = new Set(other);
  return set.size === second.size && [...set].every((v) => second.has(v));
}
