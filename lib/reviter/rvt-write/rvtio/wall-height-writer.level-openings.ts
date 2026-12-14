/**
 * Rectangular wall openings that move with a wall or a level, or whose own constraints change.
 *
 * Port of RvtIO `src/RvtIO/Writing/WallHeightWriter.LevelOpenings.cs` (MIT, copyright (c) 2026 mahach666; see
 * THIRD-PARTY-NOTICES.md). Everything is ported.
 */

import { RvtWriteRefused } from "../source.ts";
import type { PartitionTags } from "../partition-stream.ts";
import { BuiltInCategory, StorageType, UnitType } from "./built-ins.ts";
import * as GElementArchiveHandles from "./g-element-archive-handles.ts";
import * as ParameterMeasurement from "./parameter-measurement.ts";
import * as ParameterWriter from "./parameter-writer.ts";
import type { RvtRoot } from "./root.ts";
import * as UserParameterWriter from "./user-parameter-writer.ts";
import type { Capture, WideBlockWalker } from "./wide-block-walker.ts";
import { parseBasicFileInfoProperties } from "../../basic-file-info.ts";
import { SchemaRelease } from "./tf-schema.ts";
import {
  Archive,
  cutAt,
  ElementChannel,
  fitsModelRadius,
  GeometryChannel,
  geometryTag,
  HeaderChannel,
  heightEquals,
  HeightInterval,
  isOutsideWall,
  layout,
  OpeningCut,
  recordEdit,
  resizeGeometry,
  VertexTolerance,
  WALL_BASE_CONSTRAINT,
  WALL_HEIGHT_TYPE,
  type LevelMove,
  type OpeningInterval,
  type RecordEdit,
} from "./wall-height-writer.ts";
import { BuiltInParameter } from "./built-ins.ts";

type Edit = ParameterWriter.Edit;
type Pending = ParameterWriter.Pending;

export function findOpeningHost(root: RvtRoot, tags: PartitionTags, idWidth: number,
  walker: WideBlockWalker, edit: Edit, pending: Pending): bigint | null {
  let body: Uint8Array | null = null;
  ParameterWriter.scanPartitions(root, tags, idWidth, (_partition, record) => {
    if (record.block !== 0 || record.channel !== ElementChannel || record.owner !== edit.elementId)
      return;
    if (body !== null)
      throw layout();
    body = record.body.slice();
  }, pending);
  const found = body as Uint8Array | null;
  if (found === null || found.length < 2)
    return null;
  const tag = found[0]! | (found[1]! << 8);
  if (walker.class(tag)?.name !== "SWallRectOpening")
    return null;
  const walk = walker.run(found, 0, found.length, tag);
  const opening = new Archive(found, walk, walker);
  if (!walk.exact || walk.emptyEntityAt >= 0 || opening.integer(-1, "Element.m_id") !== edit.elementId)
    throw layout();
  return opening.integer(-1, "OpeningBase.m_hostId");
}

export type MovedOpenings = {
  height: HeightInterval;
  faceHeights: Map<number, HeightInterval> | null;
  edits: RecordEdit[];
  rebuild: OpeningInterval[] | null;
};

type Stored = { partition: number; body: Uint8Array };

export function moveOpenings(
  root: RvtRoot, tags: PartitionTags, idWidth: number, pending: Pending,
  wall: Archive, walker: WideBlockWalker, wallHeight: HeightInterval, openings: readonly OpeningInterval[],
  move: LevelMove | null, openingEdit: Edit | null, openingLevel: bigint | null,
  read: (body: Uint8Array, expectedClass: string, traceReferences: boolean) => Archive,
  levelElevation: (id: bigint) => number): MovedOpenings {
  const owners = new Set(openings.map((o) => wall.integer(o.step, "WallCutoutGStepBase.m_instId")));
  const records = new Map<string, Stored>();
  const key = (id: bigint, channel: number) => `${id}:${channel}`;
  ParameterWriter.scanPartitions(root, tags, idWidth, (partition, record) => {
    const id = record.owner;
    if (record.block === 0 && owners.has(id)) {
      if (records.has(key(id, record.channel)))
        throw layout();
      records.set(key(id, record.channel), { partition, body: record.body.slice() });
    }
  }, pending);
  if (records.size !== owners.size * 3)
    throw layout();

  const record = (id: bigint, channel: number): Stored => {
    const found = records.get(key(id, channel));
    if (found === undefined)
      throw layout();
    return found;
  };
  const valueOf = (opening: Archive, id: bigint, parameter: number, type: StorageType): Capture => {
    const found = ParameterWriter.findValue(walker, opening.walk, new ParameterWriter.Edit(id, BigInt(parameter), null), type);
    if (found === null || found === undefined)
      throw layout();
    return found.value;
  };
  const destination = (id: bigint, previous: number): number => {
    if (move === null || id !== move.id)
      return previous;
    if (previous === move.previous)
      return move.destination;
    throw layout();
  };
  const elevations = new Map<number, number>();
  const addElevation = (before: number, after: number): boolean => {
    if (!elevations.has(before)) {
      elevations.set(before, after);
      return true;
    }
    return elevations.get(before) === after;
  };

  const wallBaseLevel = wall.integer(-1, "Element.m_assocLevelId");
  const wallId = wall.integer(-1, "Element.m_id");
  const wallDatum = levelElevation(wallBaseLevel);
  const nextWallDatum = destination(wallBaseLevel, wallDatum);
  const release = savedRelease(root);
  if (release === null || release < 2020 || release > 2027)
    throw ParameterWriter.unverified("The saving release is needed to verify rectangular opening movement.");
  const translatesWithHost = release <= 2022;
  const openingHeights: { before: OpeningInterval; after: OpeningInterval }[] = [];
  let sharedElevationMovesApart = false;
  const edits: RecordEdit[] = [];
  for (const cut of openings) {
    const id = wall.integer(cut.step, "WallCutoutGStepBase.m_instId");
    const { partition, body } = record(id, ElementChannel);
    const header0 = record(id, HeaderChannel);
    let headerBody = header0.body;
    const { partition: geometryPartition, body: geometryBody } = record(id, GeometryChannel);
    if (partition !== header0.partition || partition !== geometryPartition)
      throw layout();

    const opening = read(body, "SWallRectOpening", false);
    const header = read(headerBody, "ElementHeader", false);
    const geometry = read(geometryBody, "GElement", true);
    if (opening.integer(-1, "Element.m_designOptionId") !== -4n
      || opening.integer(-1, "Element.m_constrInfo#") !== 0n
      || opening.walk.queue.some((tag) => walker.isA(tag, "GroupMembership") || walker.isA(tag, "ParametrizedElemParamsCellBase"))
      || header.integer(-1, "ElementHeader.m_designOptionId") !== -1n
      || header.integer(-1, "ElementHeader.m_categroryId") !== BigInt(BuiltInCategory.OST_SWallRectOpening)
      || !GElementArchiveHandles.isCanonical(geometry.walk)
      || geometry.integer(-1, idWidth === 8 ? "GRep.m_elementId" : "GInfo.m_tag") !== id)
      throw ParameterWriter.unverified("The rectangular opening has unverified geometry or dependencies.");

    const lowerReference = valueOf(opening, id, BuiltInParameter.WALL_BASE_CONSTRAINT, StorageType.ElementId);
    const upperReference = valueOf(opening, id, BuiltInParameter.WALL_HEIGHT_TYPE, StorageType.ElementId);
    const associatedLevel = opening.field(-1, "Element.m_assocLevelId");
    const lowerLevel = lowerReference.integer, upperLevel = upperReference.integer;
    if (associatedLevel.integer !== lowerLevel)
      throw layout();

    const lowerOffset = valueOf(opening, id, BuiltInParameter.WALL_BASE_OFFSET, StorageType.Double);
    const upperOffset = valueOf(opening, id, BuiltInParameter.WALL_TOP_OFFSET, StorageType.Double);
    let nextLowerLevel = lowerLevel, nextUpperLevel = upperLevel;
    let nextLowerOffset = lowerOffset.real, nextUpperOffset = upperOffset.real;
    if (openingEdit !== null && openingEdit.elementId === id) {
      const parameter = openingEdit.parameterId;
      if (parameter === WALL_BASE_CONSTRAINT) {
        if (openingLevel === null)
          throw layout();
        nextLowerLevel = openingLevel;
      } else if (parameter === WALL_HEIGHT_TYPE) {
        if (openingLevel === null)
          throw layout();
        nextUpperLevel = openingLevel;
      } else {
        const measurement = ParameterMeasurement.parse(UnitType.UT_Length, openingEdit.value ?? "");
        if (measurement === null || measurement === undefined)
          throw new RvtWriteRefused("invalid-parameter-value", "An opening offset requires a finite length with an explicit unit.");
        else if (parameter === BigInt(BuiltInParameter.WALL_BASE_OFFSET))
          nextLowerOffset = measurement;
        else if (parameter === BigInt(BuiltInParameter.WALL_TOP_OFFSET))
          nextUpperOffset = measurement;
        else
          throw layout();
      }
    }

    const constraintChanged = nextLowerLevel !== lowerLevel || nextUpperLevel !== upperLevel;
    const propertyChanged = constraintChanged || nextLowerOffset !== lowerOffset.real || nextUpperOffset !== upperOffset.real;
    const constraintMoved = move !== null && move.previous !== move.destination
      && (move.id === lowerLevel || move.id === upperLevel);
    const lowerDatum = levelElevation(lowerLevel), upperDatum = levelElevation(upperLevel);
    let bottom = destination(nextLowerLevel, levelElevation(nextLowerLevel)) + nextLowerOffset;
    let top = destination(nextUpperLevel, levelElevation(nextUpperLevel)) + nextUpperOffset;
    // Revit 2020-2022 translate both edges with the host until an opening constraint regenerates them.
    if (translatesWithHost && !propertyChanged && !constraintMoved) {
      bottom = cut.bottom + (nextWallDatum - wallDatum);
      top = cut.top + (nextWallDatum - wallDatum);
    }
    const outline = header.target(-1, "ElementHeader.m_pBBox", "Outline");
    const rectangle = opening.target(-1, "OpeningBase.m_oRectOpeningData", "RectOpeningData");
    const savedHeight = valueOf(opening, id, BuiltInParameter.WALL_USER_HEIGHT_PARAM, StorageType.Double);
    const interval = new HeightInterval(cut.bottom, savedHeight.real, top - bottom, { newBase: bottom });
    const savedSillShift = cut.bottom - (lowerDatum + lowerOffset.real);
    const savedHeadShift = cut.top - (upperDatum + upperOffset.real);
    if (savedSillShift !== savedHeadShift || (!translatesWithHost && savedSillShift !== 0)
      || opening.real(rectangle, "RectOpeningData.m_aPoint@0/2") !== cut.bottom
      || opening.real(rectangle, "RectOpeningData.m_aPoint@1/2") !== cut.top
      || opening.real(rectangle, "RectOpeningData.m_lowerLeftCorner@1") !== cut.bottom - wallDatum
      || opening.real(rectangle, "RectOpeningData.m_upperRightCorner@1") !== cut.top - wallDatum
      || interval.top !== cut.top || interval.newTop !== top
      || header.real(outline, "Outline.m_minmax@0/2") !== interval.boundsBase
      || header.real(outline, "Outline.m_minmax@1/2") !== cut.top)
      throw layout();
    const target = cutAt(wallHeight.newBase, wallHeight.newTop, bottom, top);
    if (top - bottom <= VertexTolerance || target === OpeningCut.Unverified)
      throw ParameterWriter.unverified("Changing the rectangular opening would produce an unverified cut.");
    if (!fitsModelRadius(header, outline, interval.newBoundsBase, top))
      throw new RvtWriteRefused("invalid-parameter-value", "The rectangular opening would extend beyond the verified model coordinate range.");

    if (!isOutsideWall(cut.cut)) {
      // Both elevations are checked; C#'s `|=` does not short-circuit.
      const bottomKept = addElevation(cut.bottom, bottom);
      const topKept = addElevation(cut.top, top);
      sharedElevationMovesApart = sharedElevationMovesApart || !bottomKept || !topKept;
    }
    const resized: OpeningInterval = { ...cut, bottom, top, destination: target };
    if (openingHeights.some((other) => !openingCutsRemainSeparate(other.after, resized)))
      throw ParameterWriter.unverified("Changing the rectangular opening would merge or touch another wall cut.");
    openingHeights.push({ before: cut, after: resized });
    resizeGeometry(geometry, interval, [], 0, true);
    if (!propertyChanged && bottom === cut.bottom && top === cut.top && nextWallDatum === wallDatum)
      continue;

    if (nextLowerOffset !== lowerOffset.real)
      opening.writeCapture(lowerOffset, nextLowerOffset);
    if (nextUpperOffset !== upperOffset.real)
      opening.writeCapture(upperOffset, nextUpperOffset);
    if (nextLowerLevel !== lowerLevel) {
      opening.writeId(associatedLevel, nextLowerLevel, idWidth);
      opening.writeId(lowerReference, nextLowerLevel, idWidth);
    }
    if (nextUpperLevel !== upperLevel)
      opening.writeId(upperReference, nextUpperLevel, idWidth);
    opening.write(rectangle, "RectOpeningData.m_aPoint@0/2", bottom);
    opening.write(rectangle, "RectOpeningData.m_aPoint@1/2", top);
    // The rectangle is relative to the host's base level, even when the opening has its own levels.
    opening.write(rectangle, "RectOpeningData.m_lowerLeftCorner@1", bottom - nextWallDatum);
    opening.write(rectangle, "RectOpeningData.m_upperRightCorner@1", top - nextWallDatum);
    opening.writeCapture(savedHeight, interval.after);
    header.write(outline, "Outline.m_minmax@0/2", interval.newBoundsBase);
    header.write(outline, "Outline.m_minmax@1/2", top);
    if (openingEdit !== null && openingEdit.elementId === id) {
      headerBody = updateOpeningParents(header, opening, id, wallId, lowerLevel, upperLevel, nextLowerLevel, nextUpperLevel, idWidth);
      read(headerBody, "ElementHeader", false);
    }
    read(body, "SWallRectOpening", false);
    read(geometryBody, "GElement", true);
    edits.push(recordEdit(partition, HeaderChannel, id, headerBody),
      recordEdit(partition, ElementChannel, id, body), recordEdit(partition, GeometryChannel, id, geometryBody));
  }
  const hasBoundaryCut = openingHeights.some((o) =>
    (o.before.cut !== OpeningCut.Interior && !isOutsideWall(o.before.cut))
    || (o.after.destination !== OpeningCut.Interior && !isOutsideWall(o.after.destination))
    || o.before.cut !== o.after.destination);
  if (hasBoundaryCut && (edits.length !== 0 || wallHeight.base !== wallHeight.newBase || wallHeight.top !== wallHeight.newTop))
    return { height: wallHeight, faceHeights: null, edits, rebuild: openingHeights.map((o) => o.after) };
  if (!sharedElevationMovesApart)
    return { height: wallHeight.with({ openingElevations: elevations }), faceHeights: null, edits, rebuild: null };

  // Shared elevations have to be resolved through the original cutting faces.
  wallHeight = wallHeight.with({ openingElevationsRequiringOwner: new Set(elevations.keys()) });
  const cuttingFaces = new Map<number, HeightInterval>();
  for (const { before, after } of openingHeights) {
    if (isOutsideWall(before.cut))
      continue;
    const height = wallHeight.with({
      openingElevations: new Map([[before.bottom, after.bottom], [before.top, after.top]]),
    });
    for (let side = 0; side < 4; side++) {
      const tag = wall.integer(before.step, `WallRectOpeningGStep.m_OpeningFacesIds@${side}`);
      if (tag <= 0n || tag >= 0x7fffffffn || cuttingFaces.has(Number(tag)))
        throw layout();
      cuttingFaces.set(Number(tag), height);
    }
  }
  return { height: wallHeight, faceHeights: cuttingFaces, edits, rebuild: null };
}

export function openingCutsRemainSeparate(first: OpeningInterval, second: OpeningInterval): boolean {
  return second.left - first.right > VertexTolerance || first.left - second.right > VertexTolerance
    || second.bottom - first.top > VertexTolerance || first.bottom - second.top > VertexTolerance;
}

function updateOpeningParents(header: Archive, opening: Archive, id: bigint, wall: bigint,
  lower: bigint, upper: bigint, nextLower: bigint, nextUpper: bigint, idWidth: number): Uint8Array {
  const parents = header.target(-1, "ElementHeader.m_parents", "ElementParents");
  const phase = opening.integer(-1, "Element.m_createdPhaseId");
  if (phase <= 0n || opening.integer(-1, "Element.m_demolishedPhaseId") !== -1n
    || header.walk.captures.some((c) => c.queueIndex === parents && c.declaringClass === "ElementParents"
      && c.key.endsWith("#") && c.integer !== 0n && c.field !== "m_deletion" && c.field !== "m_appearanceParents")
    || header.walk.captures.some((c) => c.declaringClass === "ElementRegenerationInfo" && c.field === "m_otherElementId" && c.integer > 0n))
    throw layout();

  const parentIds = (bottom: bigint, top: bigint): bigint[] =>
    [...new Set([phase, wall, id, bottom, top])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const encodeParents = (values: readonly bigint[]): Uint8Array => {
    const encoded = new Uint8Array(4 + values.length * idWidth);
    new DataView(encoded.buffer).setUint32(0, values.length, true);
    values.forEach((value, i) => encoded.set(UserParameterWriter.encodeElementId(value, idWidth), 4 + i * idWidth));
    return encoded;
  };

  const original = parentIds(lower, upper);
  const start = header.field(parents, "ElementParents.m_deletion#").valueOffset;
  const end = header.field(parents, "ElementParents.m_regenOnly#").valueOffset;
  if (header.integer(parents, "ElementParents.m_appearanceParents#") !== 1n
    || header.integer(parents, "ElementParents.m_appearanceParents@0") !== lower
    || !header.matches(start, end, encodeParents(original)))
    throw layout();

  if (lower === nextLower && upper === nextUpper)
    return header.body;
  if (lower !== nextLower)
    header.writeId(header.field(parents, "ElementParents.m_appearanceParents@0"), nextLower, idWidth);
  return ParameterWriter.replaceValue(header.body, start, end - start, encodeParents(parentIds(nextLower, nextUpper)));
}

export function findOpeningGeometry(
  geometry: Archive, cuttingFaces: ReadonlyMap<number, HeightInterval>, faceHandles: ReadonlyMap<number, number>,
  physicalFaces: ReadonlySet<number>, edges: ReadonlyMap<number, number>,
): { faces: Map<number, HeightInterval>; edges: Map<number, HeightInterval> } {
  const faces = new Map<number, HeightInterval>();
  for (const face of physicalFaces) {
    const height = cuttingFaces.get(geometryTag(geometry, face));
    if (height !== undefined) {
      const handle = faceHandles.get(face)!;
      if (faces.has(handle))
        throw new Error("An item with the same key has already been added.");
      faces.set(handle, height);
    }
  }
  if (faces.size !== cuttingFaces.size)
    throw layout();

  const sides = new Map<number, { first: number; second: number }>();
  for (const edge of edges.values()) {
    if (sides.has(edge))
      throw new Error("An item with the same key has already been added.");
    sides.set(edge, { first: geometry.backReference(edge, "GEdge.m_pFace@0"), second: geometry.backReference(edge, "GEdge.m_pFace@1") });
  }
  const virtualFaces = new Map<number, HeightInterval>();
  for (const face of physicalFaces) {
    const handle = faceHandles.get(face)!;
    if (geometry.optionalTarget(face, "GFace.m_pFirstLoop", "EdgeLoop") !== null)
      continue;
    if (faces.has(handle))
      throw layout();
    const adjacent = [...new Set([...sides.values()].filter((pair) => pair.first === handle || pair.second === handle)
      .map((pair) => (pair.first === handle ? pair.second : pair.first)))];
    const owner = adjacent.length === 4 ? faces.get(adjacent[0]!) : undefined;
    if (adjacent.length !== 4 || owner === undefined
      || adjacent.some((other) => { const height = faces.get(other); return height === undefined || !heightEquals(height, owner); }))
      throw layout();
    virtualFaces.set(handle, owner);
  }
  for (const [handle, owner] of virtualFaces) {
    if (faces.has(handle))
      throw new Error("An item with the same key has already been added.");
    faces.set(handle, owner);
  }
  const groups: { key: HeightInterval; count: number }[] = [];
  for (const owner of faces.values()) {
    const group = groups.find((g) => heightEquals(g.key, owner));
    if (group === undefined)
      groups.push({ key: owner, count: 1 });
    else
      group.count++;
  }
  if (groups.some((group) => group.count !== 6))
    throw layout();

  const edgeHeights = new Map<number, HeightInterval>();
  for (const [edge, { first, second }] of sides) {
    const a = faces.get(first);
    const b = faces.get(second);
    if (a !== undefined && b !== undefined && !heightEquals(a, b))
      throw layout();
    if (a !== undefined || b !== undefined)
      edgeHeights.set(edge, (a ?? b)!);
  }
  return { faces, edges: edgeHeights };
}

/**
 * `SchemaRelease.Saved(BasicFileInfoReader.Read(root)["RevitVersion"])`. Reviter's BasicFileInfo parser gives the
 * labelled `Format` (or the release of the build), which is where RvtIO's reader takes `RevitVersion` from too.
 */
export function savedRelease(root: RvtRoot): number | null {
  const stream = root.tryOpenStream("BasicFileInfo");
  if (stream === null)
    return null;
  const format = parseBasicFileInfoProperties(stream).format;
  return SchemaRelease.saved(format === undefined ? null : String(format));
}
