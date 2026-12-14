/**
 * Activating rectangular opening cuts in a wall solid that had none: each opening's cutter solid is merged into
 * the wall with history tags, fills and loops, and notches are opened where a cut crosses the top or base.
 *
 * Port of RvtIO `src/RvtIO/Writing/WallOpeningActivation.cs` (MIT, copyright (c) 2026 mahach666; see
 * THIRD-PARTY-NOTICES.md), part of the partial class `OpeningTransition` (see `wall-opening-closure.history.ts`).
 */

import { GeometryArchive, type Node } from "./wall-geometry-archive.ts";
import { cutsHost, int32Bytes, intBytes, layout, OpeningCut, sameCoordinate, type CutterGeometry, type HeightInterval } from "./wall-height-writer.ts";
import { History, NetDictionary, type Key, type OpeningTransition } from "./wall-opening-closure.history.ts";
import {
  baseSideEdge,
  Edge,
  Face,
  find,
  Frame,
  orderByMin,
  Point,
  rebuildSolid,
  Segment,
  type Contours,
} from "./wall-opening-closure.ts";
import { BoundaryCutEdges, openCut, type Notch } from "./wall-opening-top-cut.ts";

const sequenceEqual = (a: readonly number[], b: readonly number[]) => a.length === b.length && a.every((v, i) => v === b[i]);
const ordered = (values: readonly number[]) => [...values].sort((x, y) => x - y);

function cutterTag(node: Node): number {
  const value = node.integer("GInfo.m_tag");
  if (!(value >= 0))
    throw layout();
  return value;
}

function index<V>(entries: { get(key: number): V | undefined }, key: number): V {
  const found = entries.get(key);
  if (found === undefined)
    throw new Error(`The given key '${key}' was not present in the dictionary.`);
  return found;
}

export function activateCuts(t: OpeningTransition, faces: NetDictionary<number, Face>, edgesIn: NetDictionary<number, Edge>,
  cutters: readonly CutterGeometry[], height: HeightInterval, idWidth: number, baseOffset: number,
  replaysFloor: boolean): NetDictionary<number, Edge> {
  let edges = edgesIn;
  const contours: Contours = NetDictionary.from([...faces].filter(([, f]) => f.contours.length !== 0).map(([k, f]) => [k, f.contours] as const));
  const generators = [...t._generators];
  const topCut = new BoundaryCutEdges();
  const axisFace = t._wall.target(-1, "VWall.m_pRefFaces@0", "Face");
  const axisPlane = t._wall.target(axisFace, "Face.m_pSurf", "Plane");
  const vector = (field: string) => new Point(t._wall.real(axisPlane, field + "@0"), t._wall.real(axisPlane, field + "@1"),
    t._wall.real(axisPlane, field + "@2"));
  const wallAxis = vector("Plane.m_xVec");
  const axisOrigin = vector("Plane.m_origin");
  const fillOrigin = axisOrigin.withZ(axisOrigin.z - baseOffset);
  const fillTemplate = find(faces, t._sideA).node.target("GFace.m_pGFilling");
  const style = find(faces, t._sideA).node.integer("GFace.m_renderStyleId");
  if (style <= 0 || [...faces.values()].some((face) => face.node.integer("GFace.m_renderStyleId") !== style)
    || fillTemplate.integer("GFilling.m_data") !== 0 || !Number.isFinite(fillOrigin.z))
    throw layout();

  for (const { opening, geometry: cutter } of cutters) {
    const generator = t._wall.int32(opening.step, "GeomGenerator.m_id");
    if (generator <= 0 || generator === t._baseGenerator)
      throw layout();

    const faceHistory = new History(t._wall, opening.step, "Face", 3);
    const edgeHistory = new History(t._wall, opening.step, "Edge", 4);
    if (![...faceHistory.tags, ...edgeHistory.tags].every((tag) => t.generator(tag) === generator))
      throw layout();
    const priorCount = generators.length;
    const first = faceHistory.tags.length === 0 && edgeHistory.tags.length === 0;
    const throughTop = opening.destination === OpeningCut.ThroughTop;
    const throughBottom = opening.destination === OpeningCut.ThroughBottom;
    const atHead = opening.destination === OpeningCut.AtHead;
    const atSill = opening.destination === OpeningCut.AtSill;
    const atBaseSill = opening.destination === OpeningCut.AtBaseSill;
    const atBaseHead = opening.destination === OpeningCut.AtBaseHead;
    const dormantContact = atSill || atBaseHead;
    const missingHead = !faceHistory.contains([5, 0, -1, 0]);
    if (t._throughBottom && (first || missingHead || !faceHistory.contains([5, 1, -1, 0])))
      throw layout();
    const virtualHead = (throughTop || atSill) && missingHead;

    const assign = (history: History, key: Key, allocateHead = false): number => {
      if (!first && !allocateHead)
        return history.get(key);
      const tag = generators.length;
      history.add(key, tag);
      generators.push(generator);
      return tag;
    };
    const corner = (point: Point): boolean => {
      const station = point.minus(axisOrigin).dot(wallAxis);
      return (Math.abs(station - opening.left) < 1e-9 || Math.abs(station - opening.right) < 1e-9)
        && (sameCoordinate(point.z, opening.bottom) || sameCoordinate(point.z, opening.top));
    };

    const archive = new GeometryArchive(cutter);
    const subNodes = archive.root.ownedList("GGroup.m_subNodes");
    if (subNodes.length !== 1 || subNodes[0]!.integer("Geometry.m_sharedSurfInfo#") !== 0)
      throw layout();
    const solid = subNodes[0]!;
    const cutterFaces = solid.ownedList("GBRep.m_pFaces");
    const cutterEdges = solid.ownedList("Geometry.m_pEdges");
    // The cutter's head, sill, two guide planes, and jambs have fixed local tags.
    // On first activation each face receives its tag before the edges first encountered on that face.
    const localFaces = [0, 1, 2, 5, 9, 13];
    const edgeOrder: number[][] = virtualHead ? [[], [15, 11, 7, 4], [3, 17, 8], [6, 12], [10, 16], [14]]
      : [[3, 6, 10, 14], [15, 11, 7, 4], [17, 8], [12], [16], []];
    if (!sequenceEqual(ordered(cutterFaces.map(cutterTag)), localFaces)
      || !sequenceEqual(ordered(cutterEdges.map(cutterTag)), ordered(edgeOrder.flat()))
      || generators.length > 2147483647 - 64)
      throw layout();
    const cutterFrames = new Map<number, Frame>();
    for (const node of cutterFaces) {
      const key = cutterTag(node);
      if (cutterFrames.has(key))
        throw new Error("An item with the same key has already been added.");
      cutterFrames.set(key, Frame.read(node.target("Face.m_pSurf")));
    }

    const faceIds = new Map<number, number>();
    const edgeIds = new Map<number, number>();
    // A cut through the top uses the head to position its edges, then drops it from the solid.
    const temporaryHead = 2147483647 - 3;
    for (let i = 0; i < localFaces.length; i++) {
      const local = localFaces[i]!;
      faceIds.set(local, local === 0 && virtualHead ? temporaryHead
        : assign(faceHistory, [5, local, -1, 0], local === 0 && missingHead));
      for (const edge of edgeOrder[i]!)
        edgeIds.set(edge, assign(edgeHistory, [3, edge, -1, -1]));
    }
    const splitStart = generators.length;
    let nextSplit = splitStart;
    const missingSides = !edgeHistory.contains([17, t._sideA, index(faceIds, 1), 0]);
    if (t._throughBottom && missingSides)
      throw layout();
    // An existing notch can allocate new roof splits before it gains permanent head edges.
    const deferHeadSides = atHead && missingHead && !missingSides;
    const splitCount = missingSides && throughTop ? 16 : missingSides && atHead ? 8 : 0;
    for (let i = 0; i < splitCount; i++)
      generators.push(generator);
    const boundaryIds = new Map<string, number>();
    const boundaryId = (side: number, reveal: number) => {
      const found = boundaryIds.get(`${side},${reveal}`);
      if (found === undefined)
        throw new Error(`The given key '(${side}, ${reveal})' was not present in the dictionary.`);
      return found;
    };
    const reveals = missingSides && !first ? [1, 5, 13, 0] : [0, 1, 5, 13];
    if (!dormantContact)
      for (const side of [t._sideA, t._sideB])
        for (const reveal of reveals) {
          const key = `${side},${reveal}`;
          if (boundaryIds.has(key))
            throw new Error("An item with the same key has already been added.");
          boundaryIds.set(key, reveal === 0 && (virtualHead || deferHeadSides) ? temporaryHead + (side === t._sideA ? 1 : 2)
            : assign(edgeHistory, [17, side, index(faceIds, reveal), 0], missingSides || (reveal === 0 && missingHead)));
        }

    for (const node of cutterFaces) {
      const local = cutterTag(node);
      const guide = dormantContact || (atHead && local === 0) || (atBaseSill && local === 1) || local === 2 || local === 9;
      const plane = node.target("Face.m_pSurf");
      const frame = index(cutterFrames, local);
      const loop = node.target("GFace.m_pFirstLoop");
      if (loop.ref("GEdgeLoop.m_nextLoop") !== null)
        throw layout();
      if ((atSill && local === 0) || (atBaseHead && local === 1))
        continue;
      const tag = index(faceIds, local);
      node.setTag(tag);
      node.setIntersectionFace(style, idWidth, guide);
      if (guide) {
        node.setOwned("GFace.m_pFirstLoop", null);
      } else {
        const fill = fillTemplate.clone();
        const origin = frame.project(fillOrigin);
        fill.setReal("FillPatternPlacer.m_origin@0", origin.u);
        fill.setReal("FillPatternPlacer.m_origin@1", origin.v);
        fill.setReal("FillPatternPlacer.m_dir@0", local === 0 || local === 1 ? frame.x.dot(wallAxis) : 0);
        fill.setReal("FillPatternPlacer.m_dir@1", local === 0 || local === 1 ? frame.y.dot(wallAxis) : -1);
        fill.setMirroredCutFill();
        fill.setWeak("GFilling.m_pGFace", node);
        node.setOwned("GFace.m_pGFilling", fill);
      }
      if (!faces.tryAdd(tag, new Face(node, plane, frame, guide ? [] : [loop])))
        throw layout();
    }

    const boundary = new Map<string, Segment>();
    for (const node of cutterEdges) {
      const local = cutterTag(node);
      const a = cutterTag(node.target("GEdge.m_pFace@0"));
      const b = cutterTag(node.target("GEdge.m_pFace@1"));
      const faceA = faceIds.get(a);
      const faceB = faceIds.get(b);
      if (a === b || faceA === undefined || faceB === undefined || node.integer("GEdge.m_interiorEdgePnts#") !== 0)
        throw layout();
      let segment = index(cutterFrames, a).worldEdge(node, 0);
      if (!segment.matches(index(cutterFrames, b).worldEdge(node, 1))
        || !corner(segment.first) || !corner(segment.last))
        throw layout();
      if (dormantContact)
        continue;
      const tag = index(edgeIds, local);
      node.setTag(tag);
      node.setEdgeFlags(local === 3 || local === 4 || local === 10 || local === 11 || local === 17
        || (atHead && (local === 6 || local === 14)) || (atBaseSill && (local === 7 || local === 15)) ? 7 : 6);
      if ((!atBaseSill && (local === 7 || local === 15)) || (!atHead && (local === 6 || local === 14)))
        segment = new Segment(segment.last, segment.first);
      if (!edges.tryAdd(tag, new Edge(node, faceA, faceB, segment)))
        throw layout();
      if (a === 2 || a === 9 || b === 2 || b === 9) {
        const guide = a === 2 || a === 9 ? a : b;
        const reveal = guide === a ? b : a;
        const side = guide === 9 ? t._sideA : t._sideB;
        const key = `${side},${reveal}`;
        if (boundary.has(key))
          throw layout();
        boundary.set(key, segment);
      }
    }

    const addHole = (side: number, order: readonly number[]) => {
      const rim = order.map((reveal) => {
        const segment = boundary.get(`${side},${reveal}`);
        if (segment === undefined)
          throw layout();
        return segment;
      });
      const loop: number[] = new Array<number>(order.length);
      for (let i = 0; i < order.length; i++) {
        let segment = rim[i]!;
        const next = rim[(i + 1) % order.length]!;
        if (!next.first.near(segment.last) && !next.last.near(segment.last))
          segment = new Segment(segment.last, segment.first);
        if (!next.first.near(segment.last) && !next.last.near(segment.last))
          throw layout();
        const edge = find(edges, baseSideEdge(t, 2, side === t._sideA ? 0 : 1)).node.clone();
        const tag = boundaryId(side, order[i]!);
        edge.setTag(tag);
        if (!edges.tryAdd(tag, new Edge(edge, side, index(faceIds, order[i]!), segment)))
          throw layout();
        loop[i] = tag;
      }

      const start = index(contours, side)[0]!;
      contours.set(side, [start, ...orderByMin([...index(contours, side).slice(1), loop])]);
    };

    if (!dormantContact) {
      if (boundary.size !== 8)
        throw layout();
      addHole(t._sideA, [0, 13, 1, 5]);
      addHole(t._sideB, [0, 5, 1, 13]);
      if (!atHead)
        contours.add(index(faceIds, 0), [[index(edgeIds, 6), boundaryId(t._sideB, 0), index(edgeIds, 14), boundaryId(t._sideA, 0)]]);
      if (!atBaseSill)
        contours.add(index(faceIds, 1), [[index(edgeIds, 15), boundaryId(t._sideB, 1), index(edgeIds, 7), boundaryId(t._sideA, 1)]]);
      contours.add(index(faceIds, 5), [[index(edgeIds, 6), boundaryId(t._sideA, 5), index(edgeIds, 7), boundaryId(t._sideB, 5)]]);
      contours.add(index(faceIds, 13), [[index(edgeIds, 14), boundaryId(t._sideB, 13), index(edgeIds, 15), boundaryId(t._sideA, 13)]]);
    }

    if (throughTop || atHead || throughBottom || atBaseSill) {
      const crossedFace = throughBottom || atBaseSill ? 1 : 0;
      const notch: Notch = {
        opening, edges: edgeHistory, crossingFace: index(faceIds, crossedFace),
        crossingEdgeA: boundaryId(t._sideA, crossedFace), crossingEdgeB: boundaryId(t._sideB, crossedFace),
        oppositeFace: index(faceIds, 1 - crossedFace), left: index(faceIds, 5), right: index(faceIds, 13),
        back: index(faceIds, 2), front: index(faceIds, 9),
      };
      let added = 0, addedRoofSplits = 0, addedRevealSplits = 0;
      const allocateNotchEdge = (key: Key, roofSplit: boolean): number => {
        if (edgeHistory.contains(key))
          return edgeHistory.get(key);
        added++;
        if (roofSplit)
          addedRoofSplits++;
        else if (key[0] === 4)
          addedRevealSplits++;
        if (splitCount === 0 || key[0] !== 4)
          return assign(edgeHistory, key, true);
        if (nextSplit >= splitStart + splitCount)
          throw layout();
        const tag = nextSplit++;
        edgeHistory.add(key, tag);
        return tag;
      };
      edges = openCut(t, faces, edges, contours, topCut, height, notch, allocateNotchEdge);
      const full = atHead || atBaseSill ? 12 : 20;
      const partial = added === addedRoofSplits + addedRevealSplits
        && (addedRoofSplits === 0 || addedRoofSplits === 8) && (addedRevealSplits === 0 || addedRevealSplits === 8);
      if ((added !== 0 && added !== full && !partial) || (splitCount !== 0 && (nextSplit !== splitStart + splitCount || added !== full)))
        throw layout();
      if (deferHeadSides) {
        if (added !== addedRoofSplits)
          throw layout();
        const headEdges = new Map<number, number>();
        for (const side of [t._sideA, t._sideB]) {
          const temporary = boundaryId(side, 0);
          const tag = assign(edgeHistory, [17, side, index(faceIds, 0), 0], true);
          if (edges.has(tag))
            throw layout();
          find(edges, temporary).node.setTag(tag);
          if (headEdges.has(temporary))
            throw new Error("An item with the same key has already been added.");
          headEdges.set(temporary, tag);
        }
        edges = NetDictionary.from([...edges].map(([key, value]) => [headEdges.get(key) ?? key, value] as const));
      }
    }

    const flag = t._wall.field(opening.step, "WallCutoutGStepBase.m_bCutSomething");
    const cut = cutsHost(opening.cut) ? 1 : 0;
    const destination = cutsHost(opening.destination) ? 1 : 0;
    if (!t._wall.matches(flag.valueOffset, flag.valueOffset + 1, new Uint8Array([cut])))
      throw layout();
    if (cut !== destination)
      t._edits.push({ start: flag.valueOffset, end: flag.valueOffset + 1, bytes: new Uint8Array([destination]) });
    const openingSlots = dormantContact ? [-1, -1, -1, -1]
      : [throughBottom || atBaseSill ? -1 : index(faceIds, 1), throughTop || atHead ? -1 : index(faceIds, 0),
        index(faceIds, 5), index(faceIds, 13)];
    for (let i = 0; i < openingSlots.length; i++) {
      const slot = t._wall.field(opening.step, `WallRectOpeningGStep.m_OpeningFacesIds@${i}`);
      t._edits.push({ start: slot.valueOffset, end: slot.valueOffset + 4, bytes: intBytes(openingSlots[i]!) });
    }

    if (generators.length !== priorCount) {
      t._edits.push(faceHistory.replacement());
      t._edits.push(edgeHistory.replacement());
    }
  }

  const rotateSideOutline = (side: number, firstEdge: number) => {
    const loops = index(contours, side);
    const start = loops[0]!.indexOf(firstEdge);
    if (start < 0)
      throw layout();
    loops[0] = [...loops[0]!.slice(start), ...loops[0]!.slice(0, start)];
  };

  if (generators.length !== t._generators.length)
    t._edits.push({ start: t._tableStart, end: t._tableEnd, bytes: int32Bytes([generators.length, ...generators]) });
  if (replaysFloor) {
    const floor = index(contours, t._boundary);
    if (floor.length === 3) {
      // Revit writes the two end contours before the contour between the openings.
      const leftEnd = t._baseEdges.get([2, 0, 2, -1]);
      const left = floor.findIndex((loop) => loop.includes(leftEnd));
      if ((left !== 1 && left !== 2) || !floor[0]!.includes(t._baseEdges.get([2, 2, 1, -1])))
        throw layout();
      [floor[1], floor[left]] = [floor[left]!, floor[1]!];
    }
    // The saved contour starts at a vertical end edge when the opening interrupts the base.
    if (floor.length > 1) {
      rotateSideOutline(t._sideA, baseSideEdge(t, 1, 0));
      rotateSideOutline(t._sideB, baseSideEdge(t, 1, 1));
    } else if (index(contours, t._sideA).length === 1) {
      rotateSideOutline(t._sideB, baseSideEdge(t, 0, 1));
    }
  } else if (index(contours, t._roof).length === 2) {
    // Retain the wall outline's established starting edge for a single cut through the top.
    rotateSideOutline(t._sideA, baseSideEdge(t, 2, 0));
    rotateSideOutline(t._sideB, baseSideEdge(t, 2, 1));
  }
  rebuildSolid(t, faces, edges, contours, topCut);
  return edges;
}
