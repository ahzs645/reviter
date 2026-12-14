/**
 * The plan views and sketch planes that follow a level whose elevation changes.
 *
 * Port of RvtIO `src/RvtIO/Writing/LevelElevationWriter.PlanViews.cs` (MIT, copyright (c) 2026 mahach666; see
 * THIRD-PARTY-NOTICES.md), part of the partial class `LevelElevationWriter`.
 */

import { BuiltInCategory } from "./built-ins.ts";
import * as ParameterWriter from "./parameter-writer.ts";
import type { Capture, Walk } from "./wide-block-walker.ts";
import { integer, real } from "./level-elevation-writer.ts";

export type DependencyHeader = { partition: number; category: bigint | null; mainModelWithoutBounds: boolean; parents: bigint[] };

const ClipElevationFields = ["DBViewPlan.m_cutPlaneElev", "DBViewPlan.m_topClipElev", "DBViewPlan.m_bottomClipElev", "DBViewPlan.m_levelBelowElev"];
const UnlimitedPlanElevation = 999999999.9999999;
const B = (value: number) => BigInt(value);

type Stored = { partition: number; body: Uint8Array };

export function planViews(
  dependents: readonly bigint[],
  headers: ReadonlyMap<bigint, DependencyHeader>,
  records: ReadonlyMap<bigint, Stored>,
  geometryPartitions: ReadonlyMap<bigint, number>,
  hasAnalyticalGeometry: boolean, levelId: bigint, previous: number, destination: number,
  readClass: (body: Uint8Array) => string | null,
  read: (body: Uint8Array, name: string, id: bigint) => Walk,
  target: (walk: Walk, queue: number, key: string, name: string) => number,
  readLevelPlanes: (walk: Walk) => { surface: Capture; face: Capture },
): ParameterWriter.RvtPartitionRecordEdit[] {
  const edits: ParameterWriter.RvtPartitionRecordEdit[] = [];
  const fixedSketchOwners = new Map<bigint, bigint>();
  const sketches = new Map<bigint, { partition: number; body: Uint8Array; walk: Walk }>();

  const readLevel = (id: bigint): number => {
    if (id === levelId)
      return previous;
    const record = records.get(id);
    const header = headers.get(id);
    if (record === undefined || header === undefined
      || header.category !== B(BuiltInCategory.OST_Levels) || !header.mainModelWithoutBounds
      || header.partition !== record.partition)
      throw unverifiedPlan();
    const level = read(record.body, "Level", id);
    if (integer(level, "Element.m_designOptionId") !== -1n)
      throw unverifiedPlan();
    const { surface, face } = readLevelPlanes(level);
    if (surface.real !== face.real)
      throw unverifiedPlan();
    return surface.real;
  };

  const updatePlan = (id: bigint, partition: number, body: Uint8Array, view: Walk): bigint => {
    const generated = integer(view, "DBView.m_genElemId");
    const direction = integer(view, "DBViewPlan.m_planViewType");
    if (generated === null || generated <= 0n
      || integer(view, "DBView.m_isTemplate") !== 0n || integer(view, "DBView.m_viewTemplateId") !== -1n
      || integer(view, "DBView.m_primaryViewId") !== -1n || integer(view, "DBView.m_dependentViewIds#") !== 0n
      || integer(view, "DBViewPlan.m_planRegionIds#") !== 0n || integer(view, "DBViewPlan.m_idUnderlayLevel") !== -1n
      || integer(view, "DBViewPlan.m_idUnderlayTopLevel") !== -1n
      || (direction !== 1n && direction !== 2n))
      throw unverifiedPlan();

    const legacy = target(view, -1, "DBViewPlan.m_pPlanViewRange", "PlanViewRange");
    const range = target(view, -1, "DBViewPlan.m_pPlanViewRange2", "PlanViewRange2");
    for (let i = 0; i < 5; i++)
      if (integer(view, `PlanViewRange.m_levelPos@${i}`, legacy) !== 0n || real(view, legacy, `PlanViewRange.m_offsets@${i}`).real !== 0)
        throw unverifiedPlan();

    // The five saved positions kept the same semantics when the fields were renamed.
    const [levelField, offsetField] = integer(view, "PlanViewRange2.m_levelIds@4", range) !== null
      ? ["PlanViewRange2.m_levelIds@", "PlanViewRange2.m_offsets@"]
      : ["PlanViewRange2.m_viewDepthPlaneLevelIds@", "PlanViewRange2.m_viewDepthPlaneOffsets@"];
    if (integer(view, levelField + 4, range) !== -3n || real(view, range, offsetField + 4).real !== 0)
      throw unverifiedPlan();

    const old = [0, 0, 0, 0], next = [0, 0, 0, 0];
    const replacements = new Map<number, number>();
    const replace = (offset: number, value: number) => {
      if (replacements.has(offset))
        throw new Error("An item with the same key has already been added.");
      replacements.set(offset, value);
    };
    let dependsOnLevel = generated === levelId;
    for (let i = 0; i < 4; i++) {
      const reference = integer(view, levelField + i, range);
      const offset = real(view, range, offsetField + i).real;
      const field = real(view, -1, ClipElevationFields[i]!);
      if (reference !== null && reference > 0n) {
        const anchor = reference;
        const height = readLevel(anchor);
        old[i] = height + offset;
        next[i] = (anchor === levelId ? destination : height) + offset;
        dependsOnLevel ||= anchor === levelId;
      } else if (direction === 2n && (i === 1 || i === 3) && reference === -1n && offset === 0)
        old[i] = next[i] = UnlimitedPlanElevation;
      else
        throw unverifiedPlan();

      if (!Number.isFinite(next[i]!) || field.real !== old[i])
        throw unverifiedPlan();
      if (next[i] !== old[i])
        replace(field.valueOffset, next[i]!);
    }
    if (!dependsOnLevel)
      throw unverifiedPlan();
    if ((direction === 1n && (next[3]! > next[2]! || next[2]! > next[0]! || next[0]! > next[1]!))
      || (direction === 2n && (next[0] !== next[2] || next[1] !== UnlimitedPlanElevation || next[3] !== UnlimitedPlanElevation)))
      throw ParameterWriter.unverified("The new level elevation falls outside the verified plan view range.");

    const addCutterPlane = (key: string, index: number) => {
      const cutter = target(view, -1, key, "GenericPlaneCutter");
      const plane = target(view, cutter, "GenericPlaneCutter.m_pPlane", "Plane");
      const height = real(view, plane, "Plane.m_origin@2");
      if (height.real !== old[index] || real(view, plane, "Plane.m_xVec@2").real !== 0
        || real(view, plane, "Plane.m_yVec@2").real !== 0)
        throw unverifiedPlan();
      if (next[index] !== old[index])
        replace(height.valueOffset, next[index]!);
    };
    addCutterPlane("DBViewPlan.m_pCutter", 0);
    if (direction === 1n)
      addCutterPlane("DBViewPlan.m_pViewDepthCutter", 3);
    else if (integer(view, "DBViewPlan.m_pViewDepthCutter") !== 0n)
      throw unverifiedPlan();

    if (replacements.size !== 0) {
      const data = new DataView(body.buffer, body.byteOffset, body.byteLength);
      for (const [offset, value] of replacements)
        data.setFloat64(offset, value, true);
      read(body, "DBViewPlan", id);
      edits.push(ParameterWriter.recordEdit(partition, 102, BigInt.asUintN(64, id), body));
    }
    return generated;
  };

  for (const dependent of dependents) {
    const record = records.get(dependent);
    const header = headers.get(dependent);
    const dummy = geometryPartitions.get(dependent);
    const name = record === undefined ? null : readClass(record.body);
    if (record === undefined || header === undefined || !header.mainModelWithoutBounds
      || header.partition !== record.partition || dummy === undefined
      || dummy !== record.partition || name === null)
      throw unverifiedPlan();

    const walk = read(record.body, name, dependent);
    const option = integer(walk, "Element.m_designOptionId");
    if (name === "DBViewPlan" && option === -1n && header.category === B(BuiltInCategory.OST_Views)) {
      const generatedLevel = updatePlan(dependent, record.partition, record.body, walk);
      if (generatedLevel === levelId) {
        const sketchId = integer(walk, "DBView.m_fixedSketchPlaneId");
        if (sketchId === null || sketchId <= 0n || fixedSketchOwners.has(sketchId))
          throw unverifiedPlan();
        fixedSketchOwners.set(sketchId, dependent);
      }
    } else if (name === "SketchPlane" && option === -1n && header.category === -1n) {
      if (sketches.has(dependent))
        throw new Error("An item with the same key has already been added.");
      sketches.set(dependent, { partition: record.partition, body: record.body, walk });
    } else if (name === "SunAndShadowSettings" && option === -4n && header.category === B(BuiltInCategory.OST_SunStudy)
      && integer(walk, "SunAndShadowSettings.m_idLevel") === levelId) {
      // Follows the level without a saved elevation.
    } else if (name === "EnergyDataSettings" && option === -1n && header.category === -1n && !hasAnalyticalGeometry
      && integer(walk, "EnergyDataSettings.m_groundPlane") === levelId
      && integer(walk, "EnergyDataSettings.m_createAnalyticalModel") === 0n
      && integer(walk, "EnergyDataSettings.m_energyModel") === 0n) {
      // Follows the level without a saved elevation.
    } else {
      throw unverifiedPlan();
    }
  }
  if ([...fixedSketchOwners.keys()].some((id) => !sketches.has(id)))
    throw unverifiedPlan();

  const verifySketchGrid = (id: bigint, header: DependencyHeader, partition: number) => {
    const record = records.get(id);
    const dummy = geometryPartitions.get(id);
    if (!header.mainModelWithoutBounds || header.category !== B(BuiltInCategory.OST_IOSSketchGrid)
      || header.partition !== partition || record === undefined
      || record.partition !== partition || dummy === undefined || dummy !== partition)
      throw unverifiedPlan();
    const grid = read(record.body, "SketchGrid", id);
    const view = integer(grid, "SketchGrid.m_dbviewId");
    if (integer(grid, "Element.m_designOptionId") !== -4n || grid.queue.length !== 0
      || view === null || ![...fixedSketchOwners.values()].includes(view)
      || !header.parents.includes(view))
      throw unverifiedPlan();
  };

  for (const [id, sketch] of sketches) {
    if (integer(sketch.walk, "SketchPlane.m_flipZ") !== 0n || integer(sketch.walk, "SketchPlane.m_userId") !== -1n)
      throw unverifiedPlan();
    const view = fixedSketchOwners.get(id) ?? null;
    const reference = view !== null
      ? target(sketch.walk, -1, "SketchPlane.m_oPlaneRef", "OnDBViewPlaneRef")
      : target(sketch.walk, -1, "SketchPlane.m_oPlaneRef", "OnDatumPlaneRef");
    if (integer(sketch.walk, "OneElementMovablePlaneRef.m_datumPlaneId", reference) !== (view ?? levelId)
      || real(sketch.walk, reference, "OneElementMovablePlaneRef.m_vecInPlane@2").real !== 0
      || real(sketch.walk, reference, "OneElementMovablePlaneRef.m_rotation").real !== 0
      || integer(sketch.walk, "OneElementMovablePlaneRef.m_mirror", reference) !== 0n)
      throw unverifiedPlan();
    for (const [child, header] of headers)
      if (child !== id && child !== view && header.parents.includes(id))
        verifySketchGrid(child, header, sketch.partition);
    const transform = target(sketch.walk, -1, "SketchPlane.m_oTrf", "Trf");
    const height = real(sketch.walk, transform, "Trf.m_or@2");
    if (height.real !== previous)
      throw unverifiedPlan();
    if (previous !== destination) {
      write(sketch.body, height, destination);
      read(sketch.body, "SketchPlane", id);
      edits.push(ParameterWriter.recordEdit(sketch.partition, 102, BigInt.asUintN(64, id), sketch.body));
    }
  }
  return edits;
}

function unverifiedPlan(): Error {
  return ParameterWriter.unverified("The level's dependent elements or plan view range could not be verified for writing.");
}

function write(body: Uint8Array, field: Capture, value: number): void {
  new DataView(body.buffer, body.byteOffset, body.byteLength).setFloat64(field.valueOffset, value, true);
}
