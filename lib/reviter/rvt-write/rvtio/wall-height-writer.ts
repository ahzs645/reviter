/**
 * Wall heights and offsets, and the level constraints and offsets of rectangular wall openings, without Revit.
 *
 * Port of RvtIO `src/RvtIO/Writing/WallHeightWriter.cs` (MIT, copyright (c) 2026 mahach666; see
 * THIRD-PARTY-NOTICES.md). The partial class continues in `wall-height-writer.level-openings.ts`,
 * `wall-geometry-archive.ts`, `wall-opening-closure.history.ts`, `wall-opening-closure.ts`,
 * `wall-opening-top-cut.ts` and `wall-opening-activation.ts`. Everything is ported.
 */

import { RvtWriteRefused } from "../source.ts";
import type { PartitionTags } from "../partition-stream.ts";
import { BuiltInCategory, BuiltInParameter, StorageType, UnitType } from "./built-ins.ts";
import * as GElementArchiveHandles from "./g-element-archive-handles.ts";
import * as GlobalParameterWriter from "./global-parameter-writer.ts";
import * as ParameterMeasurement from "./parameter-measurement.ts";
import * as ParameterWriter from "./parameter-writer.ts";
import type { RvtRoot } from "./root.ts";
import type { SchemaClass, SchemaDocument, SchemaField } from "./tf-schema.ts";
import * as UserParameterWriter from "./user-parameter-writer.ts";
import * as WallOpeningWarnings from "./wall-opening-warnings.ts";
import { ALL_ITEMS_KEY_PREFIX, CaptureKind, WideBlockWalker, type Capture, type Walk } from "./wide-block-walker.ts";
import { findOpeningGeometry as findOpeningGeometryLocal, findOpeningHost, moveOpenings } from "./wall-height-writer.level-openings.ts";
import { OpeningTransition } from "./wall-opening-closure.history.ts";

export const HeaderChannel = 101;
export const ElementChannel = 102;
export const GeometryChannel = 103;
// This internal slot is distinct from the wall type's height parameter.
const ComputedWallHeight = -1001101n;
const ComputedWallBaseOffset = -1001111n;
export const MinimumVerifiedHeight = 0.1;
// Revit's Application.VertexTolerance in internal feet.
export const VertexTolerance = 0.0005233832795;
const MinimumNotchGap = VertexTolerance / 0.9;
const ModelRadius = 10 * 5280;
export const GeometryCoordinateTolerance = 1e-9;
export const All = ALL_ITEMS_KEY_PREFIX;

const P = (id: number) => BigInt(id);
const WALL_USER_HEIGHT_PARAM = P(BuiltInParameter.WALL_USER_HEIGHT_PARAM);
const WALL_BASE_OFFSET = P(BuiltInParameter.WALL_BASE_OFFSET);
const WALL_TOP_OFFSET = P(BuiltInParameter.WALL_TOP_OFFSET);
export const WALL_BASE_CONSTRAINT = P(BuiltInParameter.WALL_BASE_CONSTRAINT);
export const WALL_HEIGHT_TYPE = P(BuiltInParameter.WALL_HEIGHT_TYPE);

type Edit = ParameterWriter.Edit;
type Pending = ParameterWriter.Pending;
type PlanResult = ParameterWriter.PlanResult;
export type RecordEdit = ParameterWriter.PlanResult["records"][number];

/** `edit with { ... }`. */
export function editWith(edit: Edit, changes: Partial<{ elementId: bigint; parameterId: bigint; value: string | null }>): Edit {
  return new ParameterWriter.Edit(
    changes.elementId ?? edit.elementId,
    changes.parameterId ?? edit.parameterId,
    "value" in changes ? (changes.value ?? null) : edit.value,
  );
}

export function recordEdit(partition: number, channel: number, owner: bigint, body: Uint8Array): RecordEdit {
  return ParameterWriter.recordEdit(partition, channel, owner, body);
}

export function isWallOrOpeningParameter(id: bigint | number): boolean {
  const parameter = BigInt(id);
  return parameter === WALL_USER_HEIGHT_PARAM || parameter === WALL_BASE_OFFSET || parameter === WALL_TOP_OFFSET
    || isOpeningConstraint(parameter);
}

function isOpeningConstraint(parameter: bigint): boolean {
  return parameter === WALL_BASE_CONSTRAINT || parameter === WALL_HEIGHT_TYPE;
}

export type LevelMove = { id: bigint; previous: number; destination: number };

type ChannelRecord = { partition: number; body: Uint8Array };

export function plan(root: RvtRoot, tags: PartitionTags, idWidth: number, schema: SchemaDocument,
  elementIds: ReadonlySet<bigint>, edit: Edit, pending: Pending, levelMove: LevelMove | null = null): PlanResult | null {
  const walker = new WideBlockWalker(schema, captureKey, []);
  let openingEdit: Edit | null = null;
  if (levelMove === null) {
    const host = findOpeningHost(root, tags, idWidth, walker, edit, pending);
    if (host !== null) {
      if (edit.parameterId === WALL_USER_HEIGHT_PARAM)
        throw new RvtWriteRefused("read-only-parameter", "Revit computes the height of a rectangular wall opening.");
      if (!elementIds.has(host) || host === edit.elementId)
        throw layout();
      openingEdit = edit;
      edit = editWith(edit, { elementId: host });
    } else if (isOpeningConstraint(edit.parameterId)) {
      throw new RvtWriteRefused("unsupported-parameter", "This level constraint is supported on verified rectangular wall openings.");
    }
  }
  const headerWalker = new WideBlockWalker(schema, (c, f) =>
    c.name === "ElementParents" || c.name === "ElementRegenerationInfo" || c.name === "ClassDefinitionRef"
      || (c.name === "ElementHeader" && f.name === "m_categroryId") ? captureKey(c, f) : null, []);
  const planWalker = new WideBlockWalker(schema, (c, f) =>
    (c.name === "AreaPlanTopologiesInterface" && f.name === "m_pSet") || (c.name === "PlanTopologies" && f.name === "m_set")
      ? captureKey(c, f) : null, []);
  const records = new Map<number, ChannelRecord>();
  const openingRecords = new Map<bigint, Uint8Array | null>();
  const offsetEdit = edit.parameterId !== WALL_USER_HEIGHT_PARAM;
  const levels = new Map<bigint, Uint8Array | null>();
  const globals = new Set<bigint>();
  const wallTypes = new Set<bigint>();
  const related = new Set<bigint>();
  const openingDependents = new Set<bigint>();
  const warnings = new Map<bigint, Uint8Array>();
  let highestStoredOwner = 0n;
  let incompleteDependencies = false;
  let hasSpatialContext = false;
  let hasOtherWall = false;
  const owner = edit.elementId;
  const terminator = idWidth === 8 ? 0xffffffffffffffffn : 0xffffffffn;
  const maxOwner = idWidth === 4 ? 0x7fffffffn : 0x7fffffffffffffffn;
  ParameterWriter.scanPartitions(root, tags, idWidth, (partition, record) => {
    if (record.block !== 0 || record.owner === terminator)
      return;
    if (record.owner <= maxOwner && record.owner > highestStoredOwner)
      highestStoredOwner = record.owner;
    const classTag = record.body.length >= 2 ? u16(record.body, 0) : -1;
    const name = walker.class(classTag)?.name ?? null;
    if (record.owner === owner) {
      if (records.has(record.channel))
        throw ParameterWriter.unverified("The wall has duplicate project records.");
      records.set(record.channel, { partition, body: record.body.slice() });
    }

    if (record.channel === HeaderChannel && record.owner !== owner) {
      const body = record.body.slice();
      const header = headerWalker.run(body, 0, body.length, classTag);
      if (name !== "ElementHeader" || !header.exact) {
        incompleteDependencies = true;
      } else {
        const category = UserParameterWriter.integer(header, All + "ElementHeader.m_categroryId");
        hasSpatialContext ||= category === null || category === P(BuiltInCategory.OST_Rooms)
          || category === P(BuiltInCategory.OST_MEPSpaces) || category === P(BuiltInCategory.OST_Areas);
        if (!hasOtherWall && (category === null || category === P(BuiltInCategory.OST_Walls))) {
          const elementClass = UserParameterWriter.integer(header, All + "ClassDefinitionRef.m_ref");
          hasOtherWall ||= !(elementClass !== null && elementClass >= 0n && elementClass <= 0xffffn)
            || !walker.isA(Number(elementClass), "WallType");
        }
        for (const parent of header.captures) {
          if (!(parent.kind === CaptureKind.Integer
            && ((parent.declaringClass === "ElementParents" && parent.key.includes("@"))
              || (parent.declaringClass === "ElementRegenerationInfo" && parent.field === "m_otherElementId"))))
            continue;
          if (parent.integer === edit.elementId)
            related.add(record.owner);
          if (openingEdit !== null && record.owner !== openingEdit.elementId && parent.integer === openingEdit.elementId)
            openingDependents.add(record.owner);
        }
      }
    }
    if (record.channel === ElementChannel) {
      hasOtherWall = hasOtherWall || (record.owner !== owner && (name === null || walker.isA(classTag, "VWall")));
      hasSpatialContext ||= name === null || name === "LevelRoomPlan" || name === "EnergyAnalysisSpaceElem";
      if (!hasSpatialContext && walker.isA(classTag, "AreaPlanTopologiesInterface")) {
        const body = record.body.slice();
        hasSpatialContext = !hasEmptyPlanTopologies(planWalker.run(body, 0, body.length, classTag), planWalker);
      }
    }
    if (record.channel === ElementChannel && elementIds.has(record.owner)) {
      if (name === "PostedWarningElem") {
        if (warnings.has(record.owner))
          throw layout();
        warnings.set(record.owner, record.body.slice());
      }
      if (name === "ParamElemGlobal") {
        if (globals.has(record.owner))
          throw ParameterWriter.unverified("A global parameter has duplicate project records.");
        globals.add(record.owner);
      }
      if (name === "BasicWallType")
        wallTypes.add(record.owner);
      if (name === "Level")
        levels.set(record.owner, levels.has(record.owner) ? null : record.body.slice());
      if (name === "SWallRectOpening")
        openingRecords.set(record.owner, openingRecords.has(record.owner) ? null : record.body.slice());
    }
  }, pending);

  const read = (channel: number, expectedClass: string): Archive => {
    const record = records.get(channel);
    if (record === undefined || record.body.length < 2)
      throw layout();
    return readBody(record.body, expectedClass, channel === GeometryChannel);
  };

  const levelElevation = (id: bigint): number => {
    const body = levels.get(id);
    if (body === undefined || body === null)
      throw ParameterWriter.unverified("A wall constraint level does not have a unique project record.");
    const level = readBody(body, "Level", false);
    if (level.integer(-1, "Element.m_id") !== id || level.integer(-1, "Element.m_designOptionId") !== -1n)
      throw layout();
    const datum = level.target(-1, "DatumPlane.m_pSurface", "Plane");
    return level.real(datum, "Plane.m_origin@2");
  };

  const readBody = (body: Uint8Array, expectedClass: string, traceReferences: boolean): Archive => {
    const tag = u16(body, 0);
    if (walker.class(tag)?.name !== expectedClass)
      throw new RvtWriteRefused("unsupported-parameter-owner", "A wall dimension requires a verified straight basic wall.");
    const walk = walker.run(body, 0, body.length, tag, { traceArchiveReferences: traceReferences });
    if (!walk.exact || walk.emptyEntityAt >= 0)
      throw layout();
    return new Archive(body, walk, walker);
  };

  const updated = (channel: number, body: Uint8Array | null = null): RecordEdit =>
    recordEdit(records.get(channel)!.partition, channel, owner, body ?? records.get(channel)!.body);

  const wall = read(ElementChannel, "SWall");
  const openingId = (opening: OpeningInterval): bigint => wall.integer(opening.step, "WallCutoutGStepBase.m_instId");
  const headerRecord = read(HeaderChannel, "ElementHeader");
  if (wall.integer(-1, "Element.m_id") !== edit.elementId
    || wall.integer(-1, "Element.m_designOptionId") !== -1n
    || headerRecord.integer(-1, "ElementHeader.m_designOptionId") !== -1n
    || headerRecord.integer(-1, "ElementHeader.m_categroryId") !== P(BuiltInCategory.OST_Walls)
    || !wallTypes.has(wall.integer(-1, "VWall.m_WallAttributesId")))
    throw ParameterWriter.unverified("The element is outside the verified basic wall context.");

  const topConstraint = wall.integer(-1, "VWall.m_upToLevelId");
  if (openingEdit === null) {
    if (!offsetEdit && topConstraint > 0n)
      throw new RvtWriteRefused("read-only-parameter", "A level constrains the top of the wall.");
    if (edit.parameterId === WALL_TOP_OFFSET && topConstraint === -1n)
      throw new RvtWriteRefused("read-only-parameter", "The top of the wall has no level constraint.");
    GlobalParameterWriter.verifyElementParameter(walker, wall.walk, idWidth, elementIds, globals, edit.parameterId);
  }
  const roomBounding = wall.integer(-1, "HostObj.m_roomBounding");
  if (topConstraint === 0n || topConstraint < -1n || wall.walk.queue.some((tag) => walker.isA(tag, "GroupMembership"))
    || !(roomBounding === 0n || roomBounding === 1n) || (roomBounding === 1n && hasSpatialContext)
    || wall.integer(-1, "Element.m_constrInfo#") !== 0n
    || wall.integer(-1, "VWall.m_embeddedTo#") !== 0n || wall.integer(-1, "VWall.m_isStructuralSignificant") !== 0n
    || incompleteDependencies)
    throw ParameterWriter.unverified("The wall has dependencies that have not been verified for height changes.");

  const parents = headerRecord.target(-1, "ElementHeader.m_parents", "ElementParents");
  if (headerRecord.integer(parents, "ElementParents.m_hasNonDetermRegenChildren") !== 0n
    || headerRecord.integer(parents, "ElementParents.m_nonDetermRegenChildren#") !== 0n)
    throw ParameterWriter.unverified("The wall can regenerate unverified dependent elements.");

  let openingLevel: bigint | null = null;
  if (openingEdit !== null && isOpeningConstraint(openingEdit.parameterId)) {
    openingLevel = UserParameterWriter.referenceId(openingEdit.value);
    const record = openingLevel === null ? undefined : levels.get(openingLevel);
    if (openingLevel === null || record === undefined || record === null)
      throw new RvtWriteRefused("invalid-parameter-value", "An opening constraint requires the ID of a project level.");
  }

  let value: number | null = null;
  let original: Capture | null = null;
  if (levelMove === null && openingEdit === null) {
    const measured = ParameterMeasurement.parse(UnitType.UT_Length, edit.value ?? "");
    if (measured === null || measured === undefined || !(offsetEdit || measured >= MinimumVerifiedHeight))
      throw new RvtWriteRefused("invalid-parameter-value", offsetEdit
        ? "A wall offset requires a finite length with an explicit unit."
        : "Unconnected Height requires an explicit unit and a length of at least 0.1 ft.");
    value = measured;
    original = ParameterWriter.findValue(walker, wall.walk, edit, StorageType.Double)?.value ?? null;
    if (original === null)
      throw layout();
  }
  const mirror = ParameterWriter.findValue(walker, wall.walk, editWith(edit, { parameterId: ComputedWallHeight }), StorageType.Double)?.value;
  if (mirror === undefined || mirror === null)
    throw layout();
  const baseConstraint = wall.integer(-1, "Element.m_assocLevelId");
  const openingOnlyLevel = levelMove !== null && levelMove.id !== baseConstraint && levelMove.id !== topConstraint;
  const outline = headerRecord.target(-1, "ElementHeader.m_pBBox", "Outline");
  let interval = planInterval(wall, walker, edit, baseConstraint, topConstraint, value, mirror, levelElevation, levelMove);
  if (!Number.isFinite(interval.top) || interval.top <= interval.base
    || headerRecord.real(outline, "Outline.m_minmax@0/2") !== interval.boundsBase)
    throw layout();
  const boundsTop = headerRecord.real(outline, "Outline.m_minmax@1/2");
  let extendedReference = -1;
  if (!sameCoordinate(boundsTop, interval.top)) {
    if (openingEdit !== null || openingOnlyLevel)
      throw layout();
    const reference = wall.target(-1, "VWall.m_pRefFaces@3", "Face");
    extendedReference = wall.target(reference, "Face.m_pSurf", "Plane");
    if (!matchesAuxiliaryTop(interval.base, interval.before, boundsTop,
      wall.real(extendedReference, "Envelope.m_corners@1/1")))
      throw layout();
  }
  if (interval.after < MinimumVerifiedHeight || interval.newTop <= interval.newBase
    || !fitsModelRadius(headerRecord, outline, interval.newBoundsBase, interval.newTop))
    throw new RvtWriteRefused("invalid-parameter-value", "The wall would extend beyond the verified model coordinate range.");

  const moveOpeningsNeeded = levelMove !== null || openingEdit !== null;
  let openings = readOpenings(wall, walker, interval, edit.elementId, related, openingRecords, moveOpeningsNeeded);
  if ((openingOnlyLevel && openings.length === 0)
    || (openingEdit !== null && !openings.some((o) => openingId(o) === openingEdit!.elementId)))
    throw layout();
  if (moveOpeningsNeeded && openings.length !== 0 && (warnings.size !== 0 || openingDependents.size !== 0)) {
    const warningOwners = WallOpeningWarnings.openingOwners(schema, warnings);
    const owned = new Set(warningOwners.values());
    if ((openingEdit !== null && [...openingDependents].some((id) => warningOwners.get(id) !== openingEdit!.elementId))
      || openings.some((o) => cutsHost(o.cut) && owned.has(openingId(o))))
      throw ParameterWriter.unverified("The rectangular wall opening has unverified dependent elements or warnings.");
  }
  let openingEdits: RecordEdit[] = [];
  let openingFaceHeights: Map<number, HeightInterval> | null = null;
  let movedCuts: OpeningInterval[] | null = null;
  if (moveOpeningsNeeded && openings.length !== 0) {
    const openingPlan = moveOpenings(root, tags, idWidth, pending, wall, walker, interval, openings,
      levelMove, openingEdit, openingLevel, readBody, levelElevation);
    interval = openingPlan.height;
    openingFaceHeights = openingPlan.faceHeights;
    openingEdits = openingPlan.edits;
    movedCuts = openingPlan.rebuild;
    if (movedCuts !== null) {
      const moved = movedCuts;
      openings = openings.slice(0, Math.min(openings.length, moved.length))
        .map((before, i) => ({ ...before, destination: moved[i]!.destination }));
    }
  }
  const changes = openings.filter((o) => o.cut !== o.destination);
  const rebuildCut = movedCuts !== null || changes.length !== 0
    || openings.some((o) => isAtBoundary(o.cut) || isAtBaseBoundary(o.cut));
  const onlyOpeningChanges = openingEdit !== null || openingOnlyLevel;
  const changed = onlyOpeningChanges ? openingEdits.length !== 0
    : levelMove !== null ? levelMove.previous !== levelMove.destination : value !== (original?.real ?? null);
  const bottomTransition = canChangeBottomOpening(openings);
  const removesCuts = canRemoveOpeningCuts(openings);
  const activatesCuts = canActivateOpeningCuts(openings);
  const replaysFloor = movedCuts !== null ? openingReplayUsesFloor(openings) : canReplayBaseBoundaryCuts(openings);
  const movesPastOpeningHead = changes.every((o) =>
    (o.cut === OpeningCut.BelowWall && (o.destination === OpeningCut.Interior || o.destination === OpeningCut.ThroughBottom))
    || (o.destination === OpeningCut.BelowWall && (o.cut === OpeningCut.Interior || o.cut === OpeningCut.ThroughBottom)));
  if (movedCuts === null && changed && interval.newBase !== interval.base && rebuildCut && !bottomTransition && !replaysFloor
    && !(movesPastOpeningHead && (removesCuts || activatesCuts)))
    throw ParameterWriter.unverified("Moving the wall base would require an unverified opening rebuild.");
  const replay = movedCuts !== null || replaysFloor || canReplayTopCuts(openings) || canReplayBoundaryCuts(openings);
  if (changed && rebuildCut && !removesCuts && !activatesCuts && !replay
    && !bottomTransition && !canChangeTopOpening(openings))
    throw ParameterWriter.unverified("The opening topology change is outside the verified wall layout.");
  let geometry = read(GeometryChannel, "GElement");
  if (!GElementArchiveHandles.isCanonical(geometry.walk))
    throw layout();
  if (geometry.integer(-1, idWidth === 8 ? "GRep.m_elementId" : "GInfo.m_tag") !== edit.elementId)
    throw layout();
  if (extendedReference >= 0) {
    normalizeAuxiliaryTop(wall, geometry, interval, extendedReference, boundsTop);
    geometry = readBody(geometry.body, "GElement", true);
  }
  const baseMove = levelMove !== null && levelMove.id === baseConstraint ? levelMove : null;
  resizeReferencePlanes(wall, interval, openings.length, hasOtherWall, extendedReference, baseMove);
  const fillingShift = baseMove !== null ? baseMove.destination - baseMove.previous : 0;
  const faceTopology = resizeGeometry(geometry, interval, openings, fillingShift, false, openingFaceHeights);
  const topologyNodes = [...wall.nodes("GeometryTopology")];
  if (topologyNodes.length !== 2)
    throw ParameterWriter.unverified("The wall does not have both verified face topology tables.");
  const tables: { start: number; end: number }[] = [];
  for (const topology of topologyNodes) {
    const start = wall.field(topology, "GeometryTopology.m_faces#");
    const end = wall.field(topology, "FaceBackupMgr.m_faceBackup#");
    if (wall.integer(topology, "GeometryTopology.m_complete") !== 1n || !wall.matches(start.valueOffset, end.valueOffset, faceTopology))
      throw ParameterWriter.unverified("The wall face topology does not match the cached solid.");
    tables.push({ start: start.valueOffset, end: end.valueOffset });
  }
  if (!changed)
    return null;
  if (!onlyOpeningChanges) {
    if (original !== null && value !== null)
      wall.writeCapture(original, value);
    wall.writeCapture(mirror, interval.after);
    headerRecord.write(outline, "Outline.m_minmax@0/2", interval.newBoundsBase);
    headerRecord.write(outline, "Outline.m_minmax@1/2", interval.newTop);
  }
  if (rebuildCut) {
    const cutters: CutterGeometry[] = [];
    let baseOffset = 0;
    if (activatesCuts || replay) {
      const sources = replay
        ? (movedCuts ?? openings).filter((o) => !isOutsideWall(o.destination)) : changes;
      const openingIds = sources.map(openingId);
      const found = ParameterWriter.findValue(walker, wall.walk, editWith(edit, { parameterId: WALL_BASE_OFFSET }), StorageType.Double);
      if (found === null || found === undefined)
        throw layout();
      baseOffset = found.value.real;
      const openingGeometry = new Map<bigint, Archive>();
      ParameterWriter.scanPartitions(root, tags, idWidth, (_partition, record) => {
        const id = record.owner;
        if (record.block !== 0 || record.channel !== GeometryChannel || !openingIds.includes(id))
          return;
        const matches = openingEdits.filter((e) => e.channel === GeometryChannel && e.ownerId === record.owner);
        if (matches.length > 1)
          throw new Error("Sequence contains more than one matching element");
        const cutter = readBody((matches[0]?.body ?? record.body).slice(), "GElement", true);
        if (!GElementArchiveHandles.isCanonical(cutter.walk)
          || cutter.integer(-1, idWidth === 8 ? "GRep.m_elementId" : "GInfo.m_tag") !== id
          || openingGeometry.has(id))
          throw layout();
        openingGeometry.set(id, cutter);
      }, pending);
      sources.forEach((opening, i) => {
        const cutter = openingGeometry.get(openingIds[i]!);
        if (cutter === undefined)
          throw layout();
        cutters.push({ opening, geometry: cutter });
      });
    }

    const transition = new OpeningTransition(wall, changes.length === 0 ? openings[0]! : changes[0]!,
      removesCuts, activatesCuts || replay, replaysFloor);
    const solid = transition.rebuild(geometry, interval, openings, removesCuts, cutters, idWidth, baseOffset, replay);
    transition.clearCutSteps(changes.filter((o) => isOutsideWall(o.destination) && cutsHost(o.cut)));
    const resized = readBody(solid, "GElement", true);
    if (!GElementArchiveHandles.isCanonical(resized.walk))
      throw layout();
    const finalHeight = new HeightInterval(interval.newBase, interval.after, interval.after);
    const topology = resizeGeometry(resized, finalHeight,
      (movedCuts ?? openings).map((o) => ({ ...o, cut: o.destination })));
    const element = transition.apply(topology, tables);
    readBody(element, "SWall", false);
    const removedIds = changes.filter((o) => cutsHost(o.cut) && !cutsHost(o.destination)).map(openingId);
    if (removedIds.length !== 0) {
      for (const warning of warnings.values()) {
        const saved = readBody(warning, "PostedWarningElem", false);
        if (saved.walk.captures.some((c) => c.declaringClass === "WallRectOpeningWarning" && c.field === "m_elemIds"
          && c.key.includes("@") && removedIds.includes(c.integer)))
          throw layout();
      }
      if (new Set([...records.values()].map((record) => record.partition)).size !== 1)
        throw layout();
      WallOpeningWarnings.stage(root, schema, idWidth, records.get(ElementChannel)!.partition, edit.elementId,
        removedIds, highestStoredOwner, pending);
    }
    const activatedIds = changes.filter((o) => !cutsHost(o.cut) && cutsHost(o.destination)).map(openingId);
    if (activatedIds.length !== 0)
      WallOpeningWarnings.stageRemoval(root, schema, tags, idWidth, edit.elementId, activatedIds, pending);
    return onlyOpeningChanges
      ? ParameterWriter.planResult([updated(ElementChannel, element), updated(GeometryChannel, solid), ...openingEdits], null)
      : ParameterWriter.planResult([updated(HeaderChannel), updated(ElementChannel, element), updated(GeometryChannel, solid),
        ...openingEdits], null);
  }
  return onlyOpeningChanges
    ? ParameterWriter.planResult([updated(GeometryChannel), ...openingEdits], null)
    : ParameterWriter.planResult([updated(HeaderChannel), updated(ElementChannel), updated(GeometryChannel), ...openingEdits], null);
}

export type CutterGeometry = { opening: OpeningInterval; geometry: Archive };

function fitsModelRadius(header: Archive, outline: number, bottom: number, top: number): boolean {
  const x = Math.max(Math.abs(header.real(outline, "Outline.m_minmax@0/0")), Math.abs(header.real(outline, "Outline.m_minmax@1/0")));
  const y = Math.max(Math.abs(header.real(outline, "Outline.m_minmax@0/1")), Math.abs(header.real(outline, "Outline.m_minmax@1/1")));
  const z = Math.max(Math.abs(bottom), Math.abs(top));
  return x * x + y * y + z * z <= ModelRadius * ModelRadius;
}
export { fitsModelRadius };

function planInterval(wall: Archive, walker: WideBlockWalker, edit: Edit,
  baseConstraint: bigint, topConstraint: bigint, value: number | null, computedHeight: Capture,
  levelElevation: (id: bigint) => number, levelMove: LevelMove | null): HeightInterval {
  const readDouble = (parameterId: bigint): Capture => {
    const found = ParameterWriter.findValue(walker, wall.walk, editWith(edit, { parameterId }), StorageType.Double);
    if (found === null || found === undefined)
      throw layout();
    return found.value;
  };
  const destination = (id: bigint, previous: number): number => {
    if (levelMove === null || levelMove.id !== id)
      return previous;
    if (previous === levelMove.previous)
      return levelMove.destination;
    throw layout();
  };

  const baseOffset = readDouble(WALL_BASE_OFFSET);
  const baseMirror = readDouble(ComputedWallBaseOffset);
  if (baseOffset.real !== baseMirror.real)
    throw layout();

  const datum = levelElevation(baseConstraint);
  const newDatum = destination(baseConstraint, datum);
  const originalBase = datum + baseOffset.real;
  const newBaseOffset = edit.parameterId === WALL_BASE_OFFSET ? value ?? baseOffset.real : baseOffset.real;
  const newBase = newDatum + newBaseOffset;
  let originalHeight: number;
  let newHeight: number;
  if (topConstraint === -1n) {
    originalHeight = readDouble(WALL_USER_HEIGHT_PARAM).real;
    newHeight = edit.parameterId === WALL_USER_HEIGHT_PARAM ? value ?? originalHeight : originalHeight;
  } else {
    const topDatum = levelElevation(topConstraint);
    const topOffset = readDouble(WALL_TOP_OFFSET).real;
    const newTopOffset = edit.parameterId === WALL_TOP_OFFSET ? value ?? topOffset : topOffset;
    originalHeight = constrainedHeight(datum, baseOffset.real, topDatum, topOffset);
    // A previously regenerated wall can store the difference between its two saved endpoints.
    if (value === null && computedHeight.real === topDatum + topOffset - originalBase)
      originalHeight = computedHeight.real;
    const newTopDatum = destination(topConstraint, topDatum);
    newHeight = newDatum === datum && newBaseOffset === baseOffset.real && newTopDatum === topDatum && newTopOffset === topOffset
      ? originalHeight : constrainedHeight(newDatum, newBaseOffset, newTopDatum, newTopOffset);
  }
  if (originalHeight !== computedHeight.real)
    throw layout();
  if (edit.parameterId === WALL_BASE_OFFSET)
    wall.writeCapture(baseMirror, newBaseOffset);
  return new HeightInterval(originalBase, originalHeight, newHeight, { newBase });
}

// Revit removes the base offset before subtracting the base level's elevation.
export function constrainedHeight(baseElevation: number, baseOffset: number, topElevation: number, topOffset: number): number {
  return topElevation + topOffset - baseOffset - baseElevation;
}

function readOpenings(wall: Archive, walker: WideBlockWalker, height: HeightInterval,
  owner: bigint, related: ReadonlySet<bigint>, openingRecords: ReadonlyMap<bigint, Uint8Array | null>,
  moveOpeningsNeeded: boolean): OpeningInterval[] {
  const steps = [...wall.nodes("WallRectOpeningGStep")];
  const cutOwners = new Set(steps.map((step) => wall.integer(step, "WallCutoutGStepBase.m_instId")));
  if (steps.length !== cutOwners.size || !setEquals(related, cutOwners))
    throw ParameterWriter.unverified("The wall has dependencies that have not been verified for height changes.");
  if (steps.length === 0)
    return [];

  const stepList = wall.target(-1, "Element.m_geomSteps", "GeomStepList");
  const refFace = wall.target(-1, "VWall.m_pRefFaces@0", "Face");
  const refPlane = wall.target(refFace, "Face.m_pSurf", "Plane");
  const leftLimit = wall.real(refPlane, "Envelope.m_corners@0/0");
  const rightLimit = wall.real(refPlane, "Envelope.m_corners@1/0");
  const openings: OpeningInterval[] = [];
  for (let i = 0; i < steps.length; i++) {
    const step = wall.target(stepList, `GeomStepList.m_bRepFormGList@${i + 1}`, "WallRectOpeningGStep");
    const id = wall.integer(step, "WallCutoutGStepBase.m_instId");
    const body = openingRecords.get(id);
    if (step !== steps[i] || id <= 0n || body === undefined || body === null
      || wall.integer(step, "WallCutoutGStepBase.m_bIsTrueBoolean") !== 0n
      || wall.integer(step, "WallCutoutGStepBase.m_bUseUnattachedVoids") !== 0n
      || wall.integer(step, "WallCutoutGStepBase.m_removedWholeGeometry") !== 0n
      || wall.integer(step, "WallCutoutGStepBase.m_infillIdBefore") !== -1n
      || wall.integer(step, "WallCutoutGStepBase.m_infillIdAfter") !== -1n
      || wall.integer(step, "WallRectOpeningGStep.m_midEndsIds@0") !== -1n
      || wall.integer(step, "WallRectOpeningGStep.m_midEndsIds@1") !== -1n)
      throw layout();

    const walk = walker.run(body, 0, body.length, u16(body, 0));
    const opening = new Archive(body, walk, walker);
    let sourceSteps: number[] = [];
    if (!walk.exact || walk.emptyEntityAt >= 0 || opening.integer(-1, "Element.m_id") !== id
      || opening.integer(-1, "OpeningBase.m_hostId") !== owner || opening.integer(-1, "OpeningBase.m_version") !== 1n
      || (sourceSteps = [...opening.nodes("SWallRectOpeningGStep")]).length !== 1
      || opening.integer(sourceSteps[0]!, "GeomGenerator.m_id") !== wall.integer(step, "WallRectOpeningGStep.m_OpeningStepId"))
      throw layout();

    const rectangle = opening.target(-1, "OpeningBase.m_oRectOpeningData", "RectOpeningData");
    const left = opening.real(rectangle, "RectOpeningData.m_lowerLeftCorner@0");
    const right = opening.real(rectangle, "RectOpeningData.m_upperRightCorner@0");
    const z0 = opening.real(rectangle, "RectOpeningData.m_aPoint@0/2");
    const z1 = opening.real(rectangle, "RectOpeningData.m_aPoint@1/2");
    const bottom = Math.min(z0, z1);
    const top = Math.max(z0, z1);
    const cut = cutAt(height.base, height.top, bottom, top);
    const destination = moveOpeningsNeeded ? cut : cutAt(height.newBase, height.newTop, bottom, top);
    if (opening.integer(rectangle, "RectOpeningData.m_nUvFaceId") !== 0n || left <= leftLimit || right >= rightLimit
      || right <= left || cut === OpeningCut.Unverified || destination === OpeningCut.Unverified)
      throw ParameterWriter.unverified("The opening may change topology at the requested height.");

    if (wall.integer(step, "WallCutoutGStepBase.m_bCutSomething") !== (cutsHost(cut) ? 1n : 0n))
      throw layout();
    for (let side = 0; side < 4; side++) {
      const face = wall.integer(step, `WallRectOpeningGStep.m_OpeningFacesIds@${side}`);
      const missing = !cutsHost(cut) || ((cut === OpeningCut.ThroughTop || cut === OpeningCut.AtHead) && side === 1)
        || ((cut === OpeningCut.ThroughBottom || cut === OpeningCut.AtBaseSill) && side === 0);
      if (missing ? face !== -1n : face <= 0n)
        throw layout();
    }
    openings.push({ step, left, right, bottom, top, cut, destination });
  }
  return openings;
}

export const OpeningCut = {
  Unverified: 0, Interior: 1, ThroughTop: 2, AboveWall: 3, AtSill: 4, AtHead: 5, ThroughBottom: 6, BelowWall: 7,
  AtBaseSill: 8, AtBaseHead: 9,
} as const;
export type OpeningCut = (typeof OpeningCut)[keyof typeof OpeningCut];

export function cutsHost(cut: OpeningCut): boolean {
  return cut === OpeningCut.Interior || cut === OpeningCut.ThroughTop || cut === OpeningCut.AtHead
    || cut === OpeningCut.ThroughBottom || cut === OpeningCut.AtBaseSill;
}

function isAtBoundary(cut: OpeningCut): boolean {
  return cut === OpeningCut.AtSill || cut === OpeningCut.AtHead;
}

function isAtBaseBoundary(cut: OpeningCut): boolean {
  return cut === OpeningCut.AtBaseSill || cut === OpeningCut.AtBaseHead;
}

export function isOutsideWall(cut: OpeningCut): boolean {
  return cut === OpeningCut.AboveWall || cut === OpeningCut.BelowWall;
}

export function openingReplayUsesFloor(openings: readonly OpeningInterval[]): boolean {
  if (openings.length < 1 || openings.length > 2 || !separatedOpeningStations(openings))
    throw ParameterWriter.unverified("The wall's cuts cannot be replayed as separate rectangles.");
  const cuts = openings.flatMap((o) => [o.cut, o.destination]);
  if (cuts.every(isBaseLayout))
    return true;
  if (cuts.every((c) => c === OpeningCut.Interior || c === OpeningCut.ThroughTop || c === OpeningCut.AboveWall
    || c === OpeningCut.AtHead || c === OpeningCut.AtSill))
    return false;
  throw ParameterWriter.unverified("Replaying cuts on both ends of the wall has not been verified.");
}

const notReplayable = (c: OpeningCut) => c === OpeningCut.Unverified || c === OpeningCut.ThroughBottom || c === OpeningCut.BelowWall;

export function canReplayBoundaryCuts(openings: readonly OpeningInterval[]): boolean {
  return (openings.length === 1 || openings.length === 2) && separatedOpeningStations(openings)
    && openings.every((o) => !notReplayable(o.cut) && !notReplayable(o.destination)
      && !isAtBaseBoundary(o.cut) && !isAtBaseBoundary(o.destination))
    && openings.some((o) => isAtBoundary(o.cut) || isAtBoundary(o.destination));
}

export function canReplayBaseBoundaryCuts(openings: readonly OpeningInterval[]): boolean {
  return (openings.length === 1 || openings.length === 2) && separatedOpeningStations(openings)
    && openings.every((o) => isBaseLayout(o.cut) && isBaseLayout(o.destination))
    && openings.some((o) => isAtBaseBoundary(o.cut) || isAtBaseBoundary(o.destination));
}

function isBaseLayout(cut: OpeningCut): boolean {
  return cut === OpeningCut.Interior || cut === OpeningCut.ThroughBottom || cut === OpeningCut.BelowWall || isAtBaseBoundary(cut);
}

export function canChangeTopOpening(openings: readonly OpeningInterval[]): boolean {
  return canChangeOpening(openings, OpeningCut.ThroughTop);
}

function canChangeBottomOpening(openings: readonly OpeningInterval[]): boolean {
  return canChangeOpening(openings, OpeningCut.ThroughBottom);
}

function canChangeOpening(openings: readonly OpeningInterval[], boundary: OpeningCut): boolean {
  if (openings.length < 1 || openings.length > 2 || openings.filter((o) => o.cut !== o.destination).length !== 1
    || openings.some((o) => (o.cut !== OpeningCut.Interior && o.cut !== boundary)
      || (o.destination !== OpeningCut.Interior && o.destination !== boundary)
      || (o.cut === boundary && o.destination === boundary)))
    return false;
  return separatedOpeningStations(openings);
}

export function canRemoveOpeningCuts(openings: readonly OpeningInterval[]): boolean {
  return (openings.length === 1 || openings.length === 2) && separatedOpeningStations(openings)
    && openings.every((o) => o.cut !== OpeningCut.Unverified
      && ((isOutsideWall(o.destination) && (!isOutsideWall(o.cut) || o.cut === o.destination))
        || (o.cut === OpeningCut.Interior && o.destination === OpeningCut.Interior)))
    && openings.some((o) => o.cut !== o.destination);
}

export function canActivateOpeningCuts(openings: readonly OpeningInterval[]): boolean {
  if (openings.length < 1 || openings.length > 2 || !separatedOpeningStations(openings))
    return false;
  const opensBottom = openings.some((o) => o.cut === OpeningCut.BelowWall && o.destination === OpeningCut.ThroughBottom);
  if (opensBottom && openings.filter((o) => o.cut !== o.destination).length !== 1)
    return false;
  return openings.every((o) => (isOutsideWall(o.cut) || o.cut === OpeningCut.Interior)
    && (o.cut === o.destination || (isOutsideWall(o.cut)
      && (o.destination === OpeningCut.Interior
        || (o.cut === OpeningCut.AboveWall && o.destination === OpeningCut.ThroughTop)
        || (o.cut === OpeningCut.BelowWall && o.destination === OpeningCut.ThroughBottom)))))
    && openings.some((o) => o.cut !== o.destination);
}

export function canReplayTopCuts(openings: readonly OpeningInterval[]): boolean {
  const excluded = (c: OpeningCut) => c === OpeningCut.Unverified || c === OpeningCut.BelowWall;
  return openings.length === 2 && separatedOpeningStations(openings)
    && openings.every((o) => !excluded(o.cut) && !excluded(o.destination))
    && (openings.every((o) => o.cut === OpeningCut.ThroughTop)
      || (openings.every((o) => o.destination === OpeningCut.ThroughTop) && openings.some((o) => o.cut !== OpeningCut.AboveWall)))
    && openings.some((o) => o.destination !== OpeningCut.AboveWall)
    && openings.some((o) => o.cut !== o.destination);
}

function separatedOpeningStations(openings: readonly OpeningInterval[]): boolean {
  return openings.length === 1 || openings[0]!.right < openings[1]!.left || openings[1]!.right < openings[0]!.left;
}

export function cutAt(wallBase: number, wallTop: number, openingBottom: number, openingTop: number): OpeningCut {
  // Revit can retain an intermediate cut at the tolerance limit itself.
  const withinBaseContact = (elevation: number, openingEdge: number) =>
    elevation > bitIncrement(openingEdge - VertexTolerance) && elevation < bitDecrement(openingEdge + VertexTolerance);
  if (!Number.isFinite(openingBottom) || !Number.isFinite(openingTop) || openingTop <= openingBottom)
    return OpeningCut.Unverified;
  if (wallBase > openingTop + VertexTolerance)
    return OpeningCut.BelowWall;
  const distinctContacts = openingTop - openingBottom > 2 * VertexTolerance;
  if (wallBase === openingTop || (distinctContacts && withinBaseContact(wallBase, openingTop)))
    return OpeningCut.AtBaseHead;
  if ((wallBase === openingBottom || (distinctContacts && withinBaseContact(wallBase, openingBottom)))
    && wallTop > openingTop + VertexTolerance)
    return OpeningCut.AtBaseSill;
  if (openingBottom < wallBase + MinimumVerifiedHeight) {
    if (wallTop <= openingTop + VertexTolerance)
      return OpeningCut.Unverified;
    if (wallBase < bitDecrement(openingBottom - MinimumNotchGap))
      return OpeningCut.Interior;
    return wallBase > bitIncrement(openingBottom + MinimumNotchGap)
      && wallBase < bitDecrement(openingTop - MinimumNotchGap) ? OpeningCut.ThroughBottom : OpeningCut.Unverified;
  }
  const upperSill = openingBottom + VertexTolerance;
  const lowerHead = openingTop - VertexTolerance;
  if (wallTop < openingBottom - VertexTolerance)
    return OpeningCut.AboveWall;
  if (wallTop < upperSill)
    return OpeningCut.AtSill;
  if (wallTop > openingTop + VertexTolerance)
    return OpeningCut.Interior;
  if (wallTop >= lowerHead)
    return OpeningCut.AtHead;
  // At the upper sill limit, Revit can keep the opening dormant or cut through the top.
  if (wallTop <= bitIncrement(upperSill) || wallTop >= bitDecrement(openingTop - MinimumNotchGap))
    return OpeningCut.Unverified;
  return OpeningCut.ThroughTop;
}

export type OpeningInterval = {
  step: number; left: number; right: number; bottom: number; top: number; cut: OpeningCut; destination: OpeningCut;
};

export function hasEmptyPlanTopologies(walk: Walk, walker: WideBlockWalker): boolean {
  if (!walk.exact || walk.emptyEntityAt >= 0)
    return false;
  const sets = walk.captures.filter((c) => c.queueIndex === -1 && c.key === All + "AreaPlanTopologiesInterface.m_pSet");
  if (sets.length !== 1)
    return false;
  const pointer = sets[0]!;
  const set = pointer.queuePosition;
  const tag = pointer.integer;
  if (pointer.kind !== CaptureKind.PointerClass || !(set >= 0) || set >= walk.queue.length
    || BigInt(walk.queue[set]!) !== tag || walker.class(Number(tag))?.name !== "PlanTopologies")
    return false;
  return UserParameterWriter.integer(walk, All + "PlanTopologies.m_set#", set) === 0n;
}

function resizeReferencePlanes(wall: Archive, height: HeightInterval, openingCount: number, hasOtherWall: boolean,
  extendedReference: number, baseLevelMove: LevelMove | null): void {
  const driver = wall.target(-1, "VWall.m_pCurveDriver", "VWallDriver");
  const line = wall.target(driver, "CurveDriver.m_pCrv", "GLine");
  if (baseLevelMove !== null) {
    if (wall.real(line, "GLine.m_origin@2") !== baseLevelMove.previous || wall.real(line, "GLine.m_dirVec@2") !== 0)
      throw layout();
    wall.write(line, "GLine.m_origin@2", baseLevelMove.destination);
  }
  const startJoinDisabled = wall.integer(driver, "VWallDriver.m_noJoinAtEnd@0");
  const endJoinDisabled = wall.integer(driver, "VWallDriver.m_noJoinAtEnd@1");
  const allowsEndJoins = startJoinDisabled === 0n || endJoinDisabled === 0n;
  // Extending a wall into the elevation of another wall can create a join at unchanged plan endpoints.
  if (!(startJoinDisabled === 0n || startJoinDisabled === 1n) || !(endJoinDisabled === 0n || endJoinDisabled === 1n)
    || (allowsEndJoins && hasOtherWall)
    || wall.integer(driver, "CurveDriver.m_sideJoins#") !== 0n || wall.integer(driver, "CurveDriver.m_controlJoinsSet#") !== 0n
    || wall.integer(driver, "CurveDriver.m_sideAlignments#") !== 0n || wall.integer(-1, "VWall.m_pRefFaces#") !== 4n
    || wall.integer(-1, "VWall.m_oDefiningFaceRefs") !== 0n || wall.integer(-1, "HostObj.m_oGeomToElemMap") !== 0n
    || wall.integer(-1, "Element.m_dummy") !== 0n || wall.integer(-1, "Element.m_moribund") !== 0n)
    throw layout();

  const steps = wall.target(-1, "Element.m_geomSteps", "GeomStepList");
  if (wall.integer(steps, "GeomStepList.m_bRepFormGList#") !== 1n + BigInt(openingCount)
    || wall.integer(steps, "GeomStepList.m_bRepAdjustGList#") !== 1n
    || wall.integer(steps, "GeomStepList.m_bRepCutOutGList#") !== 0n || wall.integer(steps, "GeomStepList.m_bRepPostCutOutGList#") !== 0n
    || wall.integer(steps, "GeomStepList.m_nonBRepGList#") !== 1n || wall.integer(steps, "GeomStepList.m_bRepTweakGList#") !== 2n)
    throw layout();
  wall.target(steps, "GeomStepList.m_bRepFormGList@0", "BaseWallGStep");
  wall.target(steps, "GeomStepList.m_bRepAdjustGList@0", "VerticalExtensionOfLayersGStep");
  wall.target(steps, "GeomStepList.m_nonBRepGList@0", "WallRefPlanesGStep");
  const join = wall.target(steps, "GeomStepList.m_bRepTweakGList@0", "WallJoinTweakGStep");
  if (allowsEndJoins && (wall.integer(driver, "VWallDriver.m_noJoinAtMidEnds#") !== 0n
    || wall.integer(join, "WallJoinTweakGStep.m_affectedEdgesTags#") !== 0n
    || wall.integer(join, "WallJoinTweakGStep.m_idGeomJoined#") !== 0n
    || wall.integer(join, "WallJoinTweakGStep.m_healingParents#") !== 0n))
    throw layout();
  wall.target(steps, "GeomStepList.m_bRepTweakGList@1", "VCWSplitFaceGStep");
  if ([...wall.nodes("GeometryTopology")].some((q) => wall.integer(q, "GBRep.m_pFaces#") !== 0n
    || wall.integer(q, "Geometry.m_pEdges#") !== 0n
    || wall.integer(q, "FaceBackupMgr.m_faceBackup#") !== 0n || wall.integer(q, "EdgeBackupMgr.m_edgeBackup#") !== 0n)
    || [...wall.nodes("GElement")].some((q) => wall.integer(q, "GGroup.m_subNodes#") !== 0n))
    throw layout();

  const planes = new Set<number>();
  for (let i = 0; i < 4; i++) {
    const face = wall.target(-1, `VWall.m_pRefFaces@${i}`, "Face");
    const plane = wall.target(face, "Face.m_pSurf", "Plane");
    const frame = readPlane(wall, plane, height, []);
    if (planes.has(plane) || !planeFrameEquals(frame, { axis: 1, direction: 1, origin: height.base }))
      throw layout();
    planes.add(plane);
    if (plane === extendedReference)
      wall.write(plane, "Envelope.m_corners@1/1", height.after);
    else
      resizeEnvelope(wall, plane, frame, height, []);
    if (height.newBase !== height.base)
      wall.write(plane, "Plane.m_origin@2", height.newBase);
  }
  if (!setEquals(planes, new Set(wall.nodes("Plane"))))
    throw layout();
}

export function matchesAuxiliaryTop(wallBase: number, height: number, boundsTop: number, auxiliaryHeight: number): boolean {
  return auxiliaryHeight > height && auxiliaryHeight - height < GeometryCoordinateTolerance
    && boundsTop > wallBase + height && boundsTop === wallBase + auxiliaryHeight;
}

function normalizeAuxiliaryTop(wall: Archive, geometry: Archive, height: HeightInterval, reference: number, boundsTop: number): void {
  // The fourth reference plane is saved again as the first auxiliary rectangle.
  const group = geometry.target(-1, "GGroup.m_subNodes@0", "GGroup");
  const solid = geometry.target(group, "GGroup.m_subNodes@0", "Geometry");
  const face = geometry.target(solid, "GBRep.m_pFaces@0", "Face");
  const plane = geometry.target(face, "Face.m_pSurf", "Plane");
  const loop = geometry.target(face, "GFace.m_pFirstLoop", "EdgeLoop");
  if (geometry.real(-1, "GRep.m_bBox@1/2") !== boundsTop
    || geometry.integer(group, "GGroup.m_subNodes#") !== 1n || geometry.integer(solid, "GBRep.m_pFaces#") !== 1n
    || geometry.integer(solid, "Geometry.m_pEdges#") !== 4n || geometry.integer(loop, "GEdgeLoop.m_nextLoop") !== 0n)
    throw layout();

  const requireReferenceCoordinate = (field: string) => {
    if (geometry.real(plane, field) !== wall.real(reference, field))
      throw layout();
  };
  for (const field of ["origin", "xVec", "yVec"])
    for (let axis = 0; axis < 3; axis++)
      requireReferenceCoordinate(`Plane.m_${field}@${axis}`);
  requireReferenceCoordinate("Envelope.m_corners@0/0");
  requireReferenceCoordinate("Envelope.m_corners@1/0");
  requireReferenceCoordinate("Envelope.m_corners@0/1");
  requireReferenceCoordinate("Envelope.m_corners@1/1");

  const lower = wall.real(reference, "Envelope.m_corners@0/0");
  const upper = wall.real(reference, "Envelope.m_corners@1/0");
  const rise = wall.real(reference, "Envelope.m_corners@1/1");
  if (lower >= upper || wall.real(reference, "Envelope.m_corners@0/1") !== 0
    || geometry.real(loop, "Envelope.m_corners@0/0") !== lower || geometry.real(loop, "Envelope.m_corners@1/0") !== upper
    || geometry.real(loop, "Envelope.m_corners@0/1") !== 0 || geometry.real(loop, "Envelope.m_corners@1/1") !== rise)
    throw layout();

  const checkCorner = (u: Capture, v: Capture, expected: { u: number; v: number }) => {
    if (u.kind !== CaptureKind.Real || v.kind !== CaptureKind.Real || u.real !== expected.u || v.real !== expected.v)
      throw layout();
    if (v.real === rise)
      geometry.writeCapture(v, height.before);
  };
  const faceHandle = geometry.handle(solid, "GBRep.m_pFaces@0");
  const corners = [{ u: lower, v: 0 }, { u: upper, v: 0 }, { u: upper, v: rise }, { u: lower, v: rise }];
  for (let i = 0; i < corners.length; i++) {
    const edge = geometry.target(solid, `Geometry.m_pEdges@${i}`, "Edge");
    const us = [...geometry.values(edge, "EdgePnt.uv@0/0")];
    const vs = [...geometry.values(edge, "EdgePnt.uv@0/1")];
    if (geometry.backReference(edge, "GEdge.m_pFace@0") !== faceHandle || geometry.backReference(edge, "GEdge.m_pFace@1") !== 0
      || us.length !== 2 || vs.length !== 2)
      throw layout();
    checkCorner(us[0]!, vs[0]!, corners[i]!);
    checkCorner(us[1]!, vs[1]!, corners[(i + 1) % corners.length]!);
  }
  geometry.write(plane, "Envelope.m_corners@1/1", height.before);
  geometry.write(loop, "Envelope.m_corners@1/1", height.before);
  geometry.write(-1, "GRep.m_bBox@1/2", height.top);
}

export function resizeGeometry(geometry: Archive, height: HeightInterval, openings: readonly OpeningInterval[],
  fillingShift = 0, openingSolid = false, cuttingFaces: ReadonlyMap<number, HeightInterval> | null = null): Uint8Array {
  const openingLevels = new Set(openings.filter((o) => !isOutsideWall(o.cut)).flatMap((o) => [o.bottom, o.top]));
  const interiorCount = openings.filter((o) => o.cut === OpeningCut.Interior).length;
  const boundaryCutCount = openings.filter((o) => o.cut === OpeningCut.ThroughTop || o.cut === OpeningCut.ThroughBottom).length;
  const dormantContactCount = openings.filter((o) => o.cut === OpeningCut.AtSill || o.cut === OpeningCut.AtBaseHead).length;
  const cuttingContactCount = openings.filter((o) => o.cut === OpeningCut.AtHead || o.cut === OpeningCut.AtBaseSill).length;
  for (const field of ["GRep.m_bBox", "GRep.m_tightbBox"]) {
    if (geometry.real(-1, field + "@0/2") !== height.boundsBase || !sameCoordinate(geometry.real(-1, field + "@1/2"), height.top))
      throw layout();
    geometry.write(-1, field + "@0/2", height.newBoundsBase);
    geometry.write(-1, field + "@1/2", height.newTop);
  }
  const auxiliaryCount = openingSolid ? 0 : 4;
  if (geometry.integer(-1, "GGroup.m_subNodes#") !== BigInt(1 + auxiliaryCount))
    throw layout();
  const solid = geometry.target(-1, `GGroup.m_subNodes@${auxiliaryCount}`, "Geometry");
  const groups = new Set<number>();
  const solids = new Set<number>([solid]);
  const solidFaces = new Map<number, number>();
  const solidEdges = new Map<number, number>();
  const physicalSolidFaces = new Set<number>();
  for (let i = 0; i < auxiliaryCount; i++) {
    const group = geometry.target(-1, `GGroup.m_subNodes@${i}`, "GGroup");
    if (groups.has(group))
      throw layout();
    groups.add(group);
    if (geometry.integer(group, "GGroup.m_subNodes#") !== 1n)
      throw layout();
    const sub = geometry.target(group, "GGroup.m_subNodes@0", "Geometry");
    if (solids.has(sub))
      throw layout();
    solids.add(sub);
  }
  for (const q of solids) {
    const faceCount = q === solid ? 6 + 6 * (interiorCount + cuttingContactCount) + 5 * (boundaryCutCount + dormantContactCount) : 1;
    const edgeCount = q === solid ? 12 + 20 * interiorCount + 38 * boundaryCutCount + 32 * cuttingContactCount : 4;
    if (geometry.integer(q, "GBRep.m_pFaces#") !== BigInt(faceCount) || geometry.integer(q, "Geometry.m_pEdges#") !== BigInt(edgeCount)
      || geometry.integer(q, "Geometry.m_sharedSurfInfo#") !== 0n)
      throw layout();
    resizeGeometryControl(geometry, q, q === solid, height);
    for (let i = 0; i < faceCount; i++) {
      const field = `GBRep.m_pFaces@${i}`;
      const face = geometry.target(q, field, "Face");
      if (solidFaces.has(face))
        throw layout();
      solidFaces.set(face, geometry.handle(q, field));
      if (q === solid)
        physicalSolidFaces.add(face);
    }
    for (let i = 0; i < edgeCount; i++) {
      const handle = geometry.handle(q, `Geometry.m_pEdges@${i}`);
      if (solidEdges.has(handle))
        throw layout();
      solidEdges.set(handle, geometry.target(q, `Geometry.m_pEdges@${i}`, "Edge"));
    }
  }

  const openingGeometry = cuttingFaces === null ? null
    : findOpeningGeometryLocal(geometry, cuttingFaces, solidFaces, physicalSolidFaces, solidEdges);
  const facePlanes = new Map<number, number>();
  for (const face of solidFaces.keys())
    facePlanes.set(face, geometry.target(face, "Face.m_pSurf", "Plane"));
  const planeCount = new Set(facePlanes.values()).size;
  if (planeCount !== facePlanes.size)
    throw layout();
  const faces = new Map<number, PlaneFrame>();
  for (const [face, handle] of solidFaces) {
    if (faces.has(handle))
      throw new Error("An item with the same key has already been added.");
    faces.set(handle, readPlane(geometry, facePlanes.get(face)!, height, openingLevels));
  }
  const project = height.needsEndpointProjection;
  let reversedEnd = 0;
  const projectedSides = new Set<number>();
  const auxiliaryFaces = new Set<number>();
  if (project) {
    for (const [face, handle] of solidFaces)
      if (!physicalSolidFaces.has(face))
        auxiliaryFaces.add(handle);
    const ends = [...physicalSolidFaces].map((face) => solidFaces.get(face)!).filter((handle) => {
      const frame = faces.get(handle)!;
      return frame.axis === 1 && frame.direction === -1 && frame.origin === height.top;
    });
    if (ends.length !== 1)
      throw ParameterWriter.unverified("The wall dimension would require projecting endpoints in an unverified shape.");
    const end = ends[0]!;
    reversedEnd = end;
    for (const edge of solidEdges.values()) {
      const a = geometry.backReference(edge, "GEdge.m_pFace@0");
      const b = geometry.backReference(edge, "GEdge.m_pFace@1");
      const side = a === end ? b : b === end ? a : 0;
      const frame = faces.get(side);
      if (frame !== undefined && planeFrameEquals(frame, { axis: 1, direction: 1, origin: height.base }))
        projectedSides.add(side);
    }
    if (projectedSides.size !== 2)
      throw layout();
  }

  const resizeSavedEnvelope = (index: number, frame: PlaneFrame, handle: number, envelopeHeight: HeightInterval) => {
    if (!project) {
      resizeEnvelope(geometry, index, frame, envelopeHeight, openingLevels);
      return;
    }
    if (frame.axis < 0)
      return;
    const oldBase = projectedSides.has(handle) ? height.boundsBase : height.base;
    const newBase = projectedSides.has(handle) ? height.newBoundsBase : height.newBase;
    const auxiliary = auxiliaryFaces.has(handle);
    resizeProjectedUv(geometry, geometry.field(index, `Envelope.m_corners@0/${frame.axis}`), frame, envelopeHeight, oldBase, newBase,
      auxiliary, openingLevels);
    resizeProjectedUv(geometry, geometry.field(index, `Envelope.m_corners@1/${frame.axis}`), frame, envelopeHeight, oldBase, newBase,
      auxiliary, openingLevels);
  };

  const loops = new Set<number>();
  const fillings = new Set<number>();
  const cutsThroughBase = openings.some((o) => o.cut === OpeningCut.ThroughBottom);
  const faceTopology = new Map<number, number[][]>();
  for (const [face, handle] of solidFaces) {
    const plane = facePlanes.get(face)!;
    let loopOwner = face;
    let loopField = "GFace.m_pFirstLoop";
    let loop = geometry.optionalTarget(loopOwner, loopField, "EdgeLoop");
    const frame = faces.get(handle)!;
    const faceHeight = openingGeometry === null ? height : openingGeometry.faces.get(handle) ?? height;
    if ((loop === null && !openingLevels.has(frame.origin))
      || geometry.integer(face, "GFace.m_oBackgroundFilling") !== 0n)
      throw layout();
    let contours: number[][] | null = null;
    if (loop !== null && physicalSolidFaces.has(face)) {
      contours = [];
      const tag = geometryTag(geometry, face);
      if (faceTopology.has(tag))
        throw layout();
      faceTopology.set(tag, contours);
    }
    while (loop !== null) {
      const loopIndex = loop;
      if (loops.has(loopIndex) || geometry.backReference(loopIndex, "GEdgeLoop.m_pFace") !== handle
        || geometry.integer(loopIndex, "GEdgeLoop.m_open") !== 0n)
        throw layout();
      loops.add(loopIndex);
      const contour: number[] | null = contours === null ? null : [];
      const loopHeight = verifyEdgeLoop(geometry, loopIndex, geometry.handle(loopOwner, loopField), handle,
        solidEdges, contour, openingGeometry === null ? null : openingGeometry.edges);
      if (openingGeometry !== null && openingGeometry.faces.has(handle) && !heightEquals(loopHeight, faceHeight))
        throw layout();
      if (contour !== null)
        contours!.push(contour);
      resizeSavedEnvelope(loopIndex, frame, handle, loopHeight ?? faceHeight);
      loopOwner = loopIndex;
      loopField = "GEdgeLoop.m_nextLoop";
      loop = geometry.optionalTarget(loopOwner, loopField, "EdgeLoop");
    }
    resizeSavedEnvelope(plane, frame, handle, faceHeight);

    const newOrigin = faceHeight.moveEndpoint(frame.origin);
    if (newOrigin !== frame.origin)
      geometry.write(plane, "Plane.m_origin@2", newOrigin);
    const filling = geometry.optionalTarget(face, "GFace.m_pGFilling", "GFilling");
    if (filling !== null) {
      if (fillings.has(filling) || geometry.integer(filling, "GFilling.m_pGFace") !== BigInt(handle)
        || geometry.integer(filling, "GFilling.m_data") !== 0n)
        throw layout();
      fillings.add(filling);
      // Material patterns follow the base level when the wall's location line moves.
      const relativeMove = newOrigin - frame.origin - fillingShift;
      if (relativeMove !== 0 && frame.axis >= 0) {
        const origin = geometry.field(filling, `FillPatternPlacer.m_origin@${frame.axis}`);
        geometry.writeCapture(origin, origin.real - relativeMove * frame.direction);
      }
    }
  }
  if (groups.size + solids.size + solidFaces.size + solidEdges.size + planeCount + loops.size + fillings.size !== geometry.walk.queue.length)
    throw layout();

  for (const edge of solidEdges.values()) {
    if (geometry.integer(edge, "GEdge.m_interiorEdgePnts#") !== 0n)
      throw layout();
    const edgeHeight = openingGeometry === null ? height : openingGeometry.edges.get(edge) ?? height;
    for (let side = 0; side < 2; side++) {
      const handle = geometry.backReference(edge, `GEdge.m_pFace@${side}`);
      if (handle === 0)
        continue;
      const frame = faces.get(handle);
      if (frame === undefined)
        throw layout();
      if (frame.axis < 0)
        continue;
      const pair = [...geometry.values(edge, `EdgePnt.uv@${side}/${frame.axis}`)];
      if (pair.length !== 2)
        throw layout();
      const [first, last] = pair as [Capture, Capture];
      if (project) {
        const other = geometry.backReference(edge, `GEdge.m_pFace@${1 - side}`);
        const projectsBase = projectedSides.has(handle) && other === reversedEnd;
        const oldBase = projectsBase ? height.projectedBase : height.base;
        const newBase = projectsBase ? height.newProjectedBase : height.newBase;
        const otherFrame = faces.get(other);
        const cutterEdge = otherFrame !== undefined && otherFrame.axis >= 0
          && openingLevels.has(frame.origin) && openingLevels.has(otherFrame.origin);
        const projectedCutBase = cutterEdge && cutsThroughBase;
        // The split cutter edges under the top can record the projection of its preceding double.
        const projectedCutTop = cutterEdge && planeFrameEquals(frame, otherFrame) && frame.axis === 0 && frame.direction === -1
          && openings.some((o) => o.cut === OpeningCut.ThroughTop && o.top === frame.origin);
        resizeProjectedUv(geometry, first, frame, edgeHeight, oldBase, newBase, auxiliaryFaces.has(handle), openingLevels,
          projectedCutBase, projectedCutTop);
        resizeProjectedUv(geometry, last, frame, edgeHeight, oldBase, newBase, auxiliaryFaces.has(handle), openingLevels,
          projectedCutBase, projectedCutTop);
      } else {
        resizeUv(geometry, first, frame, edgeHeight, openingLevels);
        resizeUv(geometry, last, frame, edgeHeight, openingLevels);
      }
    }
  }
  return encodeFaceTopology(faceTopology);
}

function resizeGeometryControl(geometry: Archive, solid: number, physical: boolean, height: HeightInterval): void {
  const hasControlCommand = 0x4000;
  const bounds = (axis: number): { min: number; max: number } => {
    if (physical)
      return { min: geometry.real(-1, `GRep.m_tightbBox@0/${axis}`), max: geometry.real(-1, `GRep.m_tightbBox@1/${axis}`) };

    // Each auxiliary solid is a single planar face. Use its own footprint, which can lie
    // in a different horizontal cell from the physical wall.
    const face = geometry.target(solid, "GBRep.m_pFaces@0", "Face");
    const plane = geometry.target(face, "Face.m_pSurf", "Plane");
    const origin = geometry.real(plane, `Plane.m_origin@${axis}`);
    const u = geometry.real(plane, `Plane.m_xVec@${axis}`);
    const v = geometry.real(plane, `Plane.m_yVec@${axis}`);
    const u0 = u * geometry.real(plane, "Envelope.m_corners@0/0");
    const u1 = u * geometry.real(plane, "Envelope.m_corners@1/0");
    const v0 = v * geometry.real(plane, "Envelope.m_corners@0/1");
    const v1 = v * geometry.real(plane, "Envelope.m_corners@1/1");
    return { min: origin + Math.min(u0, u1) + Math.min(v0, v1), max: origin + Math.max(u0, u1) + Math.max(v0, v1) };
  };
  const x = bounds(0);
  const y = bounds(1);
  const command = encodeGeometryControl(x, y, { min: physical ? height.newBoundsBase : height.newBase, max: height.newTop });
  const flags = geometry.int32(solid, "GInfo.m_flags");
  geometry.writeInt32(solid, "GInfo.m_controlCommand", (command ?? 0) | 0);
  geometry.writeInt32(solid, "GInfo.m_flags", command !== null ? flags | hasControlCommand : flags & ~hasControlCommand);
}

export function encodeGeometryControl(x: { min: number; max: number }, y: { min: number; max: number },
  z: { min: number; max: number }): number | null {
  const encodeAxis = (bounds: { min: number; max: number }, largestCenter: number, signBit: number): number | null => {
    const padding = 1e-9;
    if (!Number.isFinite(bounds.min) || !Number.isFinite(bounds.max) || bounds.min > bounds.max)
      throw layout();

    const midpoint = bounds.min * 0.5 + bounds.max * 0.5;
    const lower = bounds.min - padding;
    const upper = bounds.max + padding;
    let step = 4;
    // Start with a four-foot cell and quadruple its size while the padded bounds do not fit.
    for (let scale = 0; scale < signBit; scale++, step *= 4) {
      const index = Math.abs(midpoint) / step;
      let magnitude = Math.trunc(index);
      if (index - magnitude > 0.5)
        magnitude++;
      const cell = Math.trunc(Math.min(magnitude, largestCenter));
      const center = (midpoint < 0 ? -cell : cell) * step;
      const distance = Math.max(center - lower, upper - center);
      if (distance < step || (scale === signBit - 1 && distance === step))
        return (cell * (signBit * 2)) | (midpoint < 0 ? signBit : 0) | scale;
    }
    return null;
  };
  const xCode = encodeAxis(x, 254, 8);
  const yCode = encodeAxis(y, 254, 8);
  const zCode = encodeAxis(z, 30, 4);
  // An unencodable axis omits the entire command. A command can also encode to the value zero.
  return xCode !== null && yCode !== null && zCode !== null ? (xCode | (yCode << 12) | (zCode << 24)) >>> 0 : null;
}

function verifyEdgeLoop(geometry: Archive, loop: number, loopHandle: number, faceHandle: number,
  edges: ReadonlyMap<number, number>, contour: number[] | null,
  edgeHeights: ReadonlyMap<number, HeightInterval> | null): HeightInterval | null {
  let previous = loopHandle;
  let current = geometry.backReference(loop, "GEdgeLoop.m_next");
  let traversed = 0;
  let opening: HeightInterval | null = null;
  while (current !== loopHandle) {
    const edge = edges.get(current);
    if (traversed++ >= edges.size || edge === undefined)
      throw layout();
    const edgeHeight = edgeHeights?.get(edge) ?? null;
    if (traversed === 1)
      opening = edgeHeight;
    else if (!heightEquals(opening, edgeHeight))
      throw layout();
    const first = geometry.backReference(edge, "GEdge.m_pFace@0") === faceHandle;
    const second = geometry.backReference(edge, "GEdge.m_pFace@1") === faceHandle;
    const side = first ? 0 : 1;
    if (first === second || geometry.backReference(edge, `GEdge.m_prev@${side}`) !== previous)
      throw layout();
    if (contour !== null) {
      const signedTag = geometryTag(geometry, edge) + 1;
      contour.push(first ? signedTag : -signedTag);
    }
    previous = current;
    current = geometry.backReference(edge, `GEdge.m_next@${side}`);
  }
  if (traversed < 3 || previous !== geometry.backReference(loop, "GEdgeLoop.m_prev"))
    throw layout();
  return opening;
}

export function geometryTag(geometry: Archive, node: number): number {
  const tag = geometry.integer(node, "GInfo.m_tag");
  if (tag >= 0n && tag < 0x7fffffffn)
    return Number(tag);
  throw layout();
}

export function encodeFaceTopology(faces: ReadonlyMap<number, number[][]>): Uint8Array {
  const values: number[] = [faces.size];
  for (const tag of [...faces.keys()].sort((a, b) => a - b)) {
    const contours = faces.get(tag)!;
    values.push(tag);
    values.push(contours.reduce((sum, contour) => sum + 1 + contour.length, 0));
    for (const contour of contours) {
      values.push(contour.length);
      values.push(...contour);
    }
  }
  return int32Bytes(values);
}

type HeightOptions = {
  newBase?: number;
  openingElevations?: ReadonlyMap<number, number> | null;
  openingElevationsRequiringOwner?: ReadonlySet<number> | null;
};

export class HeightInterval {
  readonly base: number;
  readonly before: number;
  readonly after: number;
  readonly newBase: number;
  readonly openingElevations: ReadonlyMap<number, number> | null;
  readonly openingElevationsRequiringOwner: ReadonlySet<number> | null;

  constructor(base: number, before: number, after: number, options: HeightOptions = {}) {
    this.base = base;
    this.before = before;
    this.after = after;
    this.newBase = options.newBase ?? base;
    this.openingElevations = options.openingElevations ?? null;
    this.openingElevationsRequiringOwner = options.openingElevationsRequiringOwner ?? null;
  }

  with(changes: HeightOptions): HeightInterval {
    return new HeightInterval(this.base, this.before, this.after, {
      newBase: changes.newBase ?? this.newBase,
      openingElevations: "openingElevations" in changes ? changes.openingElevations : this.openingElevations,
      openingElevationsRequiringOwner: "openingElevationsRequiringOwner" in changes
        ? changes.openingElevationsRequiringOwner : this.openingElevationsRequiringOwner,
    });
  }

  get top(): number { return this.base + this.before; }
  get newTop(): number { return this.newBase + this.after; }
  // The end plane facing down from the top reprojects its lower vertices onto adjoining
  // sides. That round trip can move the stored lower bound by a floating-point rounding step.
  get projectedBase(): number { return this.top - (this.top - this.base); }
  get newProjectedBase(): number { return this.newTop - (this.newTop - this.newBase); }
  get boundsBase(): number { return Math.min(this.base, this.projectedBase); }
  get newBoundsBase(): number { return Math.min(this.newBase, this.newProjectedBase); }
  get needsEndpointProjection(): boolean {
    return this.top - this.base !== this.before || this.newTop - this.newBase !== this.after
      || this.projectedBase !== this.base || this.newProjectedBase !== this.newBase;
  }

  moveEndpoint(position: number): number {
    if (position === this.base)
      return this.newBase;
    if (position === this.top)
      return this.newTop;
    const elevation = this.openingElevations?.get(position);
    if (elevation !== undefined)
      return elevation;
    if (this.openingElevationsRequiringOwner?.has(position) === true)
      throw ParameterWriter.unverified("The wall geometry does not identify the opening at this elevation.");
    return position;
  }
}

/** The value equality of the C# record struct (reference equality for its two collections). */
export function heightEquals(a: HeightInterval | null | undefined, b: HeightInterval | null | undefined): boolean {
  if (a === null || a === undefined || b === null || b === undefined)
    return (a ?? null) === (b ?? null);
  return doubleEquals(a.base, b.base) && doubleEquals(a.before, b.before) && doubleEquals(a.after, b.after)
    && doubleEquals(a.newBase, b.newBase) && a.openingElevations === b.openingElevations
    && a.openingElevationsRequiringOwner === b.openingElevationsRequiringOwner;
}

/** `double.Equals`: NaN equals NaN. */
export function doubleEquals(a: number, b: number): boolean {
  return a === b || (Number.isNaN(a) && Number.isNaN(b));
}

type PlaneFrame = { axis: number; direction: number; origin: number };

function planeFrameEquals(a: PlaneFrame, b: PlaneFrame | undefined): boolean {
  return b !== undefined && a.axis === b.axis && doubleEquals(a.direction, b.direction) && doubleEquals(a.origin, b.origin);
}

function readPlane(record: Archive, plane: number, height: HeightInterval, openingLevels: ReadonlySet<number> | readonly number[]): PlaneFrame {
  let origin = record.real(plane, "Plane.m_origin@2");
  if (sameCoordinate(origin, height.top))
    origin = height.top;
  const u = record.real(plane, "Plane.m_xVec@2");
  const v = record.real(plane, "Plane.m_yVec@2");
  const unit = (n: number) => n === -1 || n === 0 || n === 1;
  if ((origin !== height.base && origin !== height.top && !contains(openingLevels, origin))
    || !unit(u) || !unit(v) || (u !== 0 && v !== 0))
    throw layout();
  return u !== 0 ? { axis: 0, direction: u, origin } : { axis: v !== 0 ? 1 : -1, direction: v, origin };
}

function contains(levels: ReadonlySet<number> | readonly number[], value: number): boolean {
  return levels instanceof Set ? levels.has(value) : (levels as readonly number[]).some((level) => level === value);
}

function resizeEnvelope(record: Archive, queueIndex: number, plane: PlaneFrame, height: HeightInterval,
  openingLevels: ReadonlySet<number> | readonly number[]): void {
  if (plane.axis < 0)
    return;
  resizeUv(record, record.field(queueIndex, `Envelope.m_corners@0/${plane.axis}`), plane, height, openingLevels);
  resizeUv(record, record.field(queueIndex, `Envelope.m_corners@1/${plane.axis}`), plane, height, openingLevels);
}

function resizeUv(record: Archive, point: Capture, plane: PlaneFrame, height: HeightInterval,
  openingLevels: ReadonlySet<number> | readonly number[]): void {
  if (point.kind !== CaptureKind.Real)
    throw layout();
  // Keep the stored length exact in the two frames anchored at the wall ends.
  const endDirection = plane.origin === height.base ? plane.direction : plane.origin === height.top ? -plane.direction : 0;
  if (endDirection !== 0 && sameCoordinate(point.real, endDirection * height.before)) {
    if (height.after !== height.before)
      record.writeCapture(point, endDirection * height.after);
    return;
  }
  const worldZ = plane.origin + point.real * plane.direction;
  const movesWithTop = sameCoordinate(worldZ, height.top);
  if (worldZ !== height.base && !movesWithTop && !contains(openingLevels, worldZ))
    throw layout();
  const destinationZ = movesWithTop ? height.newTop : height.moveEndpoint(worldZ);
  const destinationOrigin = height.moveEndpoint(plane.origin);
  if (destinationZ !== worldZ || destinationOrigin !== plane.origin) {
    const coordinate = (destinationZ - destinationOrigin) * plane.direction;
    if (coordinate !== point.real)
      record.writeCapture(point, coordinate);
  }
}

function resizeProjectedUv(record: Archive, point: Capture, frame: PlaneFrame, height: HeightInterval,
  oldBase: number, newBase: number, auxiliary: boolean, openingLevels: ReadonlySet<number>, projectedCutBase = false,
  projectedCutTop = false): void {
  if (point.kind !== CaptureKind.Real)
    throw layout();
  // An auxiliary face can project the upper vertex one world-coordinate rounding step away from the physical solid.
  const world = frame.origin + point.real * frame.direction;
  let destination: number;
  if (point.real === (oldBase - frame.origin) * frame.direction) {
    destination = newBase;
  } else if (point.real === (height.top - frame.origin) * frame.direction || (auxiliary && sameCoordinate(world, height.top))
    || (projectedCutTop && point.real === (bitDecrement(height.top) - frame.origin) * frame.direction)) {
    destination = height.newTop;
  } else {
    const opening = matchProjectedOpeningLevel(point.real, frame.origin, frame.direction, openingLevels);
    if (opening !== null)
      destination = height.moveEndpoint(opening);
    // Split edges between vertical cutter faces can round at the base by one world-coordinate step.
    else if (projectedCutBase && sameCoordinate(world, oldBase))
      destination = newBase;
    else
      throw layout();
  }
  const coordinate = (destination - height.moveEndpoint(frame.origin)) * frame.direction;
  if (coordinate !== point.real)
    record.writeCapture(point, coordinate);
}

export function matchProjectedOpeningLevel(coordinate: number, origin: number, direction: number,
  openingLevels: Iterable<number>): number | null {
  let match: number | null = null;
  for (const level of openingLevels) {
    if (coordinate !== (level - origin) * direction)
      continue;
    if (match !== null)
      throw layout();
    match = level;
  }
  return match;
}

// Revit can round a cut's top coordinate to the adjacent double when projecting it onto a face.
export function sameCoordinate(actual: number, expected: number): boolean {
  return actual === expected || actual === bitIncrement(expected) || actual === bitDecrement(expected);
}

function captureKey(declaring: SchemaClass, field: SchemaField): string | null {
  return GlobalParameterWriter.captureKey(declaring, field) ?? All + declaring.name + "." + field.name;
}

export function layout(): RvtWriteRefused {
  return ParameterWriter.unverified("The wall height or dependent geometry does not have a verified layout.");
}

// ---- small helpers for C# semantics ----

const scratch = new DataView(new ArrayBuffer(8));

/** `Math.BitIncrement`. */
export function bitIncrement(x: number): number {
  if (Number.isNaN(x) || x === Infinity)
    return x;
  if (x === 0)
    return Number.MIN_VALUE;
  scratch.setFloat64(0, x, true);
  const bits = scratch.getBigInt64(0, true);
  scratch.setBigInt64(0, x > 0 ? bits + 1n : bits - 1n, true);
  return scratch.getFloat64(0, true);
}

/** `Math.BitDecrement`. */
export function bitDecrement(x: number): number {
  if (Number.isNaN(x) || x === -Infinity)
    return x;
  if (x === 0)
    return -Number.MIN_VALUE;
  scratch.setFloat64(0, x, true);
  const bits = scratch.getBigInt64(0, true);
  scratch.setBigInt64(0, x > 0 ? bits - 1n : bits + 1n, true);
  return scratch.getFloat64(0, true);
}

export function u16(body: Uint8Array, offset: number): number {
  return body[offset]! | (body[offset + 1]! << 8);
}

export function int32Bytes(values: readonly number[]): Uint8Array {
  const bytes = new Uint8Array(4 * values.length);
  const view = new DataView(bytes.buffer);
  values.forEach((value, i) => view.setInt32(4 * i, value, true));
  return bytes;
}

export function intBytes(value: number): Uint8Array {
  return int32Bytes([value]);
}

export function setEquals<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): boolean {
  if (a.size !== b.size)
    return false;
  for (const value of a)
    if (!b.has(value))
      return false;
  return true;
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((value, i) => value === b[i]);
}

/**
 * The record walk of one element body, read and written by capture key. The body is changed in place.
 */
export class Archive {
  readonly body: Uint8Array;
  readonly walk: Walk;
  private readonly walker: WideBlockWalker;
  private readonly fields = new Map<string, Capture[]>();

  constructor(body: Uint8Array, walk: Walk, walker: WideBlockWalker) {
    this.body = body;
    this.walk = walk;
    this.walker = walker;
    for (const capture of walk.captures) {
      const key = `${capture.queueIndex}\u0000${capture.key}`;
      const list = this.fields.get(key);
      if (list === undefined)
        this.fields.set(key, [capture]);
      else
        list.push(capture);
    }
  }

  matches(start: number, end: number, expected: Uint8Array): boolean {
    return start >= 2 && end >= start && end < this.body.length && bytesEqual(this.body.subarray(start, end), expected);
  }

  *nodes(name: string): Iterable<number> {
    for (let index = 0; index < this.walk.queue.length; index++)
      if (this.walker.class(this.walk.queue[index]!)?.name === name)
        yield index;
  }

  values(queue: number, key: string): readonly Capture[] {
    return this.fields.get(`${queue}\u0000${All}${key}`) ?? [];
  }

  field(queue: number, key: string): Capture {
    const values = this.values(queue, key);
    if (values.length !== 1)
      throw layout();
    return values[0]!;
  }

  integer(queue: number, key: string): bigint {
    const field = this.field(queue, key);
    if (field.kind === CaptureKind.Integer || field.kind === CaptureKind.PointerClass)
      return field.integer;
    throw layout();
  }

  int32(queue: number, key: string): number {
    const value = this.integer(queue, key);
    if (value >= -0x80000000n && value <= 0x7fffffffn)
      return Number(value);
    throw layout();
  }

  writeInt32(queue: number, key: string, value: number): void {
    const field = this.field(queue, key);
    if (field.kind !== CaptureKind.Integer || !(field.valueOffset >= 2) || field.valueOffset > this.body.length - 4)
      throw layout();
    new DataView(this.body.buffer, this.body.byteOffset, this.body.byteLength).setInt32(field.valueOffset, value, true);
  }

  real(queue: number, key: string): number {
    const field = this.field(queue, key);
    if (field.kind === CaptureKind.Real && Number.isFinite(field.real))
      return field.real;
    throw layout();
  }

  target(queue: number, key: string, expectedClass: string): number {
    const target = this.optionalTarget(queue, key, expectedClass);
    if (target === null)
      throw layout();
    return target;
  }

  handle(queue: number, key: string): number {
    const field = this.field(queue, key);
    if (field.kind !== CaptureKind.PointerClass || !(field.integer > 0n) || !(field.valueOffset >= 2)
      || field.valueOffset > this.body.length - 4)
      throw layout();
    return new DataView(this.body.buffer, this.body.byteOffset, this.body.byteLength).getUint32(field.valueOffset, true);
  }

  backReference(queue: number, key: string): number {
    const field = this.field(queue, key);
    if (field.kind === CaptureKind.Integer && field.valueOffset >= 2 && field.integer >= 0n && field.integer <= 0xffffffffn)
      return Number(field.integer);
    throw layout();
  }

  optionalTarget(queue: number, key: string, expectedClass: string): number | null {
    const field = this.field(queue, key);
    if (field.kind === CaptureKind.PointerClass && field.integer === 0n)
      return null;
    if (field.kind !== CaptureKind.PointerClass || !(field.integer > 0n) || !(field.queuePosition >= 0)
      || field.queuePosition >= this.walk.queue.length || BigInt(this.walk.queue[field.queuePosition]!) !== field.integer
      || this.walker.class(Number(field.integer))?.name !== expectedClass)
      throw layout();
    return field.queuePosition;
  }

  writeId(field: Capture, value: bigint, idWidth: number): void {
    if (field.kind !== CaptureKind.Integer || field.valueOffset < 2
      || field.valueOffset > this.body.length - idWidth
      || !bytesEqual(this.body.subarray(field.valueOffset, field.valueOffset + idWidth),
        UserParameterWriter.encodeElementId(field.integer, idWidth)))
      throw layout();
    this.body.set(UserParameterWriter.encodeElementId(value, idWidth), field.valueOffset);
  }

  write(queue: number, key: string, value: number): void {
    this.writeCapture(this.field(queue, key), value);
  }

  writeCapture(field: Capture, value: number): void {
    if (field.kind !== CaptureKind.Real || field.valueOffset < 2
      || field.valueOffset > this.body.length - 8 || !Number.isFinite(value))
      throw layout();
    new DataView(this.body.buffer, this.body.byteOffset, this.body.byteLength).setFloat64(field.valueOffset, value, true);
  }
}
