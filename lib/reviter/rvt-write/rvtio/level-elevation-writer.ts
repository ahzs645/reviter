/**
 * Level elevations: the level's saved plane and face, and the walls, rectangular openings, plan views and sketch
 * planes that follow the level.
 *
 * Port of RvtIO `src/RvtIO/Writing/LevelElevationWriter.cs` (MIT, copyright (c) 2026 mahach666; see
 * THIRD-PARTY-NOTICES.md). The partial class continues in `level-elevation-writer.plan-views.ts`.
 */

import { RvtWriteRefused } from "../source.ts";
import type { PartitionTags } from "../partition-stream.ts";
import { BuiltInCategory, BuiltInParameter, StorageType, UnitType } from "./built-ins.ts";
import { bitIncrement } from "./dotnet-number.ts";
import * as GlobalParameterWriter from "./global-parameter-writer.ts";
import * as ParameterFormulaEvaluator from "./parameter-formula-evaluator.ts";
import * as ParameterMeasurement from "./parameter-measurement.ts";
import * as ParameterWriter from "./parameter-writer.ts";
import type { RvtRoot } from "./root.ts";
import type { SchemaDocument } from "./tf-schema.ts";
import * as UserParameterWriter from "./user-parameter-writer.ts";
import * as WallHeightWriter from "./wall-height-writer.ts";
import * as WallOpeningWarnings from "./wall-opening-warnings.ts";
import { ALL_ITEMS_KEY_PREFIX, bodyTag, CaptureKind, WideBlockWalker, type Capture, type Walk } from "./wide-block-walker.ts";
import { planViews, type DependencyHeader } from "./level-elevation-writer.plan-views.ts";

const All = ALL_ITEMS_KEY_PREFIX;
const ElevationTolerance = 1e-9;

const CONTEXT_CLASSES = new Set([
  "Element", "Level", "LevelAttributes", "DatumPlane", "Face", "Plane", "Instance",
  "Trf", "ActiveGeoLocationTrackingElement", "DBView", "DBViewPlan", "PlanViewRange", "PlanViewRange2",
  "GenericPlaneCutter", "SketchPlane", "SketchGrid", "OneElementMovablePlaneRef", "SunAndShadowSettings",
  "EnergyDataSettings", "OpeningBase", "ParamValueElementId",
]);
const HEADER_CLASSES = new Set(["ElementHeader", "ElementParents", "ElementRegenerationInfo", "ClassDefinitionRef"]);
const PLAN_RECORD_CLASSES = new Set(["Level", "DBViewPlan", "SketchPlane", "SketchGrid", "SunAndShadowSettings", "EnergyDataSettings", "SWallRectOpening"]);

type Stored = { partition: number; body: Uint8Array };

export function plan(root: RvtRoot, tags: PartitionTags, idWidth: number, schema: SchemaDocument,
  elementIds: ReadonlySet<bigint>, edit: ParameterWriter.Edit, pending: ParameterWriter.Pending): ParameterWriter.PlanResult | null {
  const elevation = ParameterMeasurement.parse(UnitType.UT_Length, edit.value ?? "");
  if (elevation === null)
    throw new RvtWriteRefused("invalid-parameter-value", "Level elevation requires a finite length with units.");

  const walker = new WideBlockWalker(schema, (type, field) =>
    CONTEXT_CLASSES.has(type.name) ? All + type.name + "." + field.name : GlobalParameterWriter.captureKey(type, field), []);
  const headerWalker = new WideBlockWalker(schema, (type, field) =>
    HEADER_CLASSES.has(type.name) ? All + type.name + "." + field.name : null, []);
  const target = new Map<number, Stored>();
  const headers = new Map<bigint, DependencyHeader>();
  const globals = new Set<bigint>();
  const context = new Map<bigint, Uint8Array>();
  let trackerId: bigint | null = null;
  let hasAnalyticalGeometry = false;
  const dependents: bigint[] = [];
  const walls = new Set<bigint>();
  const planRecords = new Map<bigint, Stored>();
  const warnings = new Map<bigint, Uint8Array>();
  const geometryPartitions = new Map<bigint, number>();

  const className = (body: Uint8Array): string | null =>
    body.length >= 2 ? walker.class(bodyTag(body))?.name ?? null : null;
  const read = (body: Uint8Array, name: string, id: bigint): Walk => {
    if (className(body) !== name)
      throw ParameterWriter.unverified("A level elevation record has an unexpected class.");
    const record = walker.run(body, 0, body.length, bodyTag(body));
    if (!record.exact || integer(record, "Element.m_id") !== id)
      throw ParameterWriter.unverified("A level elevation record could not be read exactly.");
    return record;
  };
  const targetOf = (walk: Walk, queue: number, key: string, name: string): number => {
    const found = walk.captures.filter((c) => c.queueIndex === queue && c.key === All + key);
    const pointer = found.length === 1 ? found[0]! : null;
    if (pointer !== null && pointer.kind === CaptureKind.PointerClass && pointer.integer > 0n && pointer.queuePosition >= 0
      && pointer.queuePosition < walk.queue.length && BigInt(walk.queue[pointer.queuePosition]!) === pointer.integer
      && walker.class(walk.queue[pointer.queuePosition]!)?.name === name)
      return pointer.queuePosition;
    throw ParameterWriter.unverified("A level elevation reference has unverified storage.");
  };
  const planeElevations = (walk: Walk): { surface: Capture; face: Capture } => {
    const surface = targetOf(walk, -1, "DatumPlane.m_pSurface", "Plane");
    const face = targetOf(walk, -1, "DatumPlane.m_pFace", "Face");
    const faceSurface = targetOf(walk, face, "Face.m_pSurf", "Plane");
    for (const plane of [surface, faceSurface])
      if (real(walk, plane, "Plane.m_xVec@2").real !== 0 || real(walk, plane, "Plane.m_yVec@2").real !== 0)
        throw ParameterWriter.unverified("A saved level plane is not horizontal.");
    return { surface: real(walk, surface, "Plane.m_origin@2"), face: real(walk, faceSurface, "Plane.m_origin@2") };
  };
  const readContext = (id: bigint, name: string): Walk => {
    const body = id > 0n ? context.get(id) : undefined;
    if (body === undefined)
      throw ParameterWriter.unverified("A level type or project elevation reference is missing.");
    return read(body, name, id);
  };

  ParameterWriter.scanPartitions(root, tags, idWidth, (partition, record) => {
    const owner = BigInt.asIntN(64, record.owner);
    if (record.block !== 0 || !elementIds.has(owner))
      return;
    const tag = record.body.length >= 2 ? bodyTag(record.body) : -1;
    const name = walker.class(tag)?.name ?? null;
    if (owner === edit.elementId) {
      if (target.has(record.channel))
        throw ParameterWriter.unverified("The level has duplicate project records.");
      target.set(record.channel, { partition, body: record.body.slice() });
    }
    if (record.channel === 101) {
      if (name !== "ElementHeader")
        throw ParameterWriter.unverified("A project element has an unverified header.");
      const body = record.body.slice();
      const header = headerWalker.run(body, 0, body.length, tag);
      if (!header.exact)
        throw ParameterWriter.unverified("A project header could not be read exactly to check level dependencies.");
      const parents = [...new Set(header.captures.filter((c) => c.kind === CaptureKind.Integer
        && c.integer > 0n && ((c.declaringClass === "ElementParents" && c.key.includes("@"))
          || (c.declaringClass === "ElementRegenerationInfo" && c.field === "m_otherElementId")))
        .map((c) => c.integer))];
      if (headers.has(owner))
        throw ParameterWriter.unverified("A project element has duplicate headers.");
      headers.set(owner, {
        partition, category: integer(header, "ElementHeader.m_categroryId"),
        mainModelWithoutBounds: integer(header, "ElementHeader.m_designOptionId") === -1n && integer(header, "ElementHeader.m_pBBox") === 0n,
        parents,
      });
      if (owner !== edit.elementId && parents.includes(edit.elementId))
        dependents.push(owner);
    }
    if (record.channel === 103) {
      const geometryPartition = name === "SerializedDummy" && record.body.length === 2 ? partition : -1;
      if (geometryPartitions.has(owner))
        geometryPartitions.set(owner, -1);
      else
        geometryPartitions.set(owner, geometryPartition);
    }
    if (record.channel !== 102)
      return;
    if (name === "SWall")
      walls.add(owner);
    if (name === "PostedWarningElem") {
      if (warnings.has(owner))
        throw ParameterWriter.unverified("A warning has duplicate project records.");
      warnings.set(owner, record.body.slice());
    }
    hasAnalyticalGeometry ||= name === "EnergyAnalysisDetailModel" || name === "EnergyAnalysisSpaceElem" || name === "EnergyAnalysisSurface";
    if (name !== null && PLAN_RECORD_CLASSES.has(name)) {
      if (planRecords.has(owner))
        throw ParameterWriter.unverified("A level dependency has duplicate project records.");
      planRecords.set(owner, { partition, body: record.body.slice() });
    }
    if (name === "ParamElemGlobal") {
      if (globals.has(owner))
        throw ParameterWriter.unverified("A global parameter has duplicate project records.");
      globals.add(owner);
    }
    if (name === "LevelAttributes" || name === "GeoLocation" || name === "ActiveGeoLocationTrackingElement") {
      if (context.has(owner) || (name === "ActiveGeoLocationTrackingElement" && trackerId !== null))
        throw ParameterWriter.unverified("The level has ambiguous type or project coordinate records.");
      context.set(owner, record.body.slice());
      if (name === "ActiveGeoLocationTrackingElement")
        trackerId = owner;
    }
  }, pending);

  const element = target.get(102);
  if (element === undefined || className(element.body) !== "Level")
    throw new RvtWriteRefused("unsupported-parameter-owner", "A level elevation edit requires a project level.");
  let removedOwners = 0;
  for (const key of pending.removedProjectOwners)
    if (elementIds.has(BigInt.asIntN(64, BigInt(key.slice(key.indexOf(":") + 1)))))
      removedOwners++;
  if (headers.size !== elementIds.size - removedOwners)
    throw ParameterWriter.unverified("The level's dependent elements require verification before changing its elevation.");
  const head = target.get(101);
  const geometry = target.get(103);
  if (target.size !== 3 || head === undefined || geometry === undefined
    || head.partition !== element.partition || geometry.partition !== element.partition
    || className(geometry.body) !== "SerializedDummy"
    || !walker.run(geometry.body, 0, geometry.body.length, bodyTag(geometry.body)).exact)
    throw ParameterWriter.unverified("The level does not have the expected header and geometry records.");
  const ownHeader = headerWalker.run(head.body, 0, head.body.length, bodyTag(head.body));
  const level = read(element.body, "Level", edit.elementId);
  if (integer(ownHeader, "ElementHeader.m_categroryId") !== BigInt(BuiltInCategory.OST_Levels)
    || integer(ownHeader, "ElementHeader.m_designOptionId") !== -1n
    || integer(ownHeader, "ElementHeader.m_pBBox") !== 0n
    || integer(level, "Element.m_designOptionId") !== -1n
    || level.queue.some((tag) => walker.isA(tag, "GroupMembership")))
    throw ParameterWriter.unverified("The level is outside the verified main model context.");
  GlobalParameterWriter.verifyElementParameter(walker, level, idWidth, elementIds, globals, edit.parameterId);

  const typeId = integer(level, "Level.m_attrId") ?? 0n;
  const type = readContext(typeId, "LevelAttributes");
  const elevationBase = integer(type, "LevelAttributes.m_baseElevation");
  const tracker = trackerId as bigint | null;
  if ((elevationBase !== 0n && elevationBase !== 1n) || tracker === null)
    throw ParameterWriter.unverified("The level's elevation base could not be identified.");
  const tracking = readContext(tracker, "ActiveGeoLocationTrackingElement");
  const locationField = elevationBase === 0n ? "m_projectGeoLocationId" : "m_activeGeoLocationId";
  const location = readContext(integer(tracking, "ActiveGeoLocationTrackingElement." + locationField) ?? 0n, "GeoLocation");
  const info = targetOf(location, -1, "Instance.m_pInstanceInfo", "InstanceInfo");
  if (real(location, info, "Trf.m_3x3@0/2").real !== 0 || real(location, info, "Trf.m_3x3@1/2").real !== 0
    || real(location, info, "Trf.m_3x3@2/0").real !== 0 || real(location, info, "Trf.m_3x3@2/1").real !== 0
    || real(location, info, "Trf.m_3x3@2/2").real !== 1)
    throw ParameterWriter.unverified("The project elevation transform does not preserve a vertical axis.");
  const origin = real(location, info, "Trf.m_or@2").real;
  const destination = elevation + origin;
  if (!Number.isFinite(destination))
    throw new RvtWriteRefused("invalid-parameter-value", "The elevation is outside the representable project coordinate range.");

  const { surface, face } = planeElevations(level);
  if (surface.real !== face.real || surface.valueOffset === face.valueOffset)
    throw ParameterWriter.unverified("The level's saved plane and face disagree.");
  const retain = surface.real === destination || isRetainedElevation(surface.real - origin, elevation);
  const wallDependents = new Set(dependents.filter((id) => walls.has(id)));
  const openingHosts = new Set<bigint>();
  let warningOwners: Map<bigint, bigint> | null = null;
  const openings = new Set<bigint>();
  const hasOpeningConstraint = (opening: Walk, id: bigint): boolean =>
    ParameterWriter.findValue(walker, opening, new ParameterWriter.Edit(id, BigInt(BuiltInParameter.WALL_BASE_CONSTRAINT), null), StorageType.ElementId)?.value.integer === edit.elementId
    || ParameterWriter.findValue(walker, opening, new ParameterWriter.Edit(id, BigInt(BuiltInParameter.WALL_HEIGHT_TYPE), null), StorageType.ElementId)?.value.integer === edit.elementId;
  for (const [id, record] of planRecords) {
    if (className(record.body) !== "SWallRectOpening")
      continue;
    const header = headers.get(id);
    if (header === undefined)
      throw new Error(`The given key '${id}' was not present in the dictionary.`);
    if (!dependents.includes(id) && !header.parents.some((parent) => wallDependents.has(parent)))
      continue;
    const opening = read(record.body, "SWallRectOpening", id);
    const host = integer(opening, "OpeningBase.m_hostId");
    if (host === null || !walls.has(host)
      || (!wallDependents.has(host) && !hasOpeningConstraint(opening, id))
      || header.category !== BigInt(BuiltInCategory.OST_SWallRectOpening) || header.partition !== record.partition
      || !header.parents.includes(host)
      || [...headers].some(([key, value]) => key !== id && key !== host && value.parents.includes(id)
        && ((warningOwners ??= WallOpeningWarnings.openingOwners(schema, warnings)).get(key) ?? 0n) !== id))
      throw ParameterWriter.unverified("The level has an opening with unverified host or dependencies.");
    openingHosts.add(host);
    openings.add(id);
  }

  const nonWallDependents = dependents.filter((id) => !wallDependents.has(id) && !openings.has(id));
  const nextElevation = retain ? surface.real : destination;
  const related: ParameterWriter.RvtPartitionRecordEdit[] = nonWallDependents.length !== 0
    ? planViews(nonWallDependents, headers, planRecords, geometryPartitions, hasAnalyticalGeometry, edit.elementId,
      surface.real, nextElevation, className, read, targetOf, planeElevations)
    : [];
  for (const wall of new Set([...wallDependents, ...openingHosts])) {
    const move: WallHeightWriter.LevelMove = { id: edit.elementId, previous: surface.real, destination: nextElevation };
    const wallPlan = WallHeightWriter.plan(root, tags, idWidth, schema, elementIds, WallHeightWriter.editWith(edit, { elementId: wall }), pending, move);
    if (wallPlan !== null)
      related.push(...wallPlan.records);
  }
  if (retain)
    return null;
  const updated = element.body;
  const view = new DataView(updated.buffer, updated.byteOffset, updated.byteLength);
  view.setFloat64(surface.valueOffset, destination, true);
  view.setFloat64(face.valueOffset, destination, true);
  const revised = planeElevations(read(updated, "Level", edit.elementId));
  if (revised.surface.real !== destination || revised.face.real !== destination)
    throw ParameterWriter.unverified("The revised elevation could not be read back.");
  return ParameterWriter.planResult([ParameterWriter.recordEdit(element.partition, 102, BigInt.asUintN(64, edit.elementId), updated), ...related], null);
}

// Revit compares the displayed elevations before transforming the new value into project coordinates.
function isRetainedElevation(current: number, requested: number): boolean {
  const magnitude = Math.abs(current) + Math.abs(requested);
  if (!Number.isFinite(magnitude))
    throw ParameterWriter.unverified("The elevation comparison overflows the verified numeric range.");
  if (magnitude < ElevationTolerance
    || ParameterFormulaEvaluator.isWithinVerifiedRelativeTolerance(current, requested))
    return true;
  if (Math.abs(current - requested) <= bitIncrement(magnitude * ElevationTolerance))
    throw ParameterWriter.unverified("The elevation change is at Revit's numeric comparison cutoff.");
  return false;
}

export function integer(walk: Walk, field: string, queue = -1): bigint | null {
  return UserParameterWriter.integer(walk, All + field, queue);
}

export function real(walk: Walk, queue: number, field: string): Capture {
  const found = walk.captures.filter((c) => c.queueIndex === queue && c.key === All + field);
  const capture = found.length === 1 ? found[0]! : null;
  if (capture !== null && capture.kind === CaptureKind.Real && capture.valueOffset >= 2 && Number.isFinite(capture.real))
    return capture;
  throw ParameterWriter.unverified("A level coordinate could not be read exactly.");
}
