import assert from "node:assert/strict";
import test from "node:test";

import { ownerHeaderCategories, type ElementOwnershipDecode } from "../lib/reviter/element-relations.ts";
import type { ElementHeader } from "../lib/reviter/element-headers.ts";
import { elementManifest, makeReport, reportElementManifest } from "../lib/reviter/export-report.ts";
import type { ConvertResult, ElementBoundsRecord } from "../lib/reviter/types.ts";

const STAIRS = -2_000_120;

function bounds(elementId: number, min: [number, number, number], max: [number, number, number]): ElementBoundsRecord {
  return {
    elementId,
    stream: "Partitions/325",
    chunkIndex: 1,
    rawOffset: 0,
    recordOffset: 0,
    boundsFeet: { min: { x: min[0], y: min[1], z: min[2] }, max: { x: max[0], y: max[1], z: max[2] } },
  };
}

function ownership(pairs: Array<[number, number | null]>): ElementOwnershipDecode {
  return {
    format: "revit-2024-2027-elem-table",
    declaredRecordCount: pairs.length + 1,
    decodedRecordCount: pairs.length,
    skippedLeadingRecordCount: 1,
    rootRecordCount: pairs.filter(([, owner]) => owner == null).length,
    selfOwnedRecordCount: 0,
    danglingOwnerCount: 0,
    records: pairs.map(([elementId, owningElementId], index) => ({ elementId, owningElementId, byteOffset: 34 + 40 * index })),
    relations: [],
  };
}

// Stair 1295966 has no bounds and owns two drawn runs and an undrawn stringer.
// Stair 1271877 has bounds but is not drawn; it owns a drawn landing.
// Railing 500 owns only an undrawn element, so nothing shows it is drawn.
// 600 owns a drawn element but its header states no category; 700 is a view.
function stairResult(): ConvertResult {
  return {
    ok: true,
    fileName: "stairs.rvt",
    byteLength: 1,
    meshes: [{
      name: "Stairs",
      positions: new Float32Array(),
      colors: new Float32Array(),
      indices: new Uint32Array(),
      elementIds: new Uint32Array([1296001, 1296002, 1271900, 601, 701]),
      materialIndex: 0,
    }],
    materials: [],
    segments: [],
    elementBounds: [
      bounds(1296001, [0, 0, 0], [4, 10, 6]),
      bounds(1296002, [0, 10, 6], [4, 20, 12]),
      bounds(1296003, [-1, 0, 0], [0, 20, 12]),
      bounds(1271877, [50, 0, 0], [60, 10, 15]),
      bounds(1271900, [50, 0, 7], [60, 5, 8]),
      bounds(501, [0, 0, 0], [1, 1, 1]),
      bounds(601, [0, 0, 0], [1, 1, 1]),
      bounds(701, [0, 0, 0], [1, 1, 1]),
    ],
    nativeProfiles: [],
    decoderCoverage: {
      revitVersion: 2027, activeDecoders: [], nativeCurves: 0, nativeProfiles: 0, nativeMeshes: 0,
      nativeMaterialDefinitions: 0, nativeMaterialAssignments: 0, approximateSolids: 0,
      nativeCategorisedElements: 0, geometryFidelity: "native-bounds-envelope",
      materialFidelity: "display-fallback", semanticFidelity: "record-code-heuristic",
    },
    origin: { x: 0, y: 0, z: 0 },
    bbox: { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 1, z: 1 } },
    levels: [],
    stats: {
      streamCount: 1, partitionStreams: 1, gzipChunks: 1, inflatedBytes: 1,
      candidatesFound: 0, candidatesFocused: 0, candidatesUsed: 0,
      vertexCount: 0, triangleCount: 0, meshCount: 1,
      boundsRecordsFound: 8, solidBoundsRecords: 0, durationMs: 1,
    },
    warnings: [],
    method: "partition-bounds-recovery",
    elementOwnership: ownership([
      [1295966, null],
      [1296001, 1295966],
      [1296002, 1295966],
      [1296003, 1295966],
      [1271877, null],
      [1271900, 1271877],
      [500, null],
      [501, 500],
      [601, 600],
      [701, 700],
    ]),
    nativeIdentity: {
      identities: [{ elementId: 1295966, uniqueId: "339ca8c6-010a-4ce4-b3ce-2ebd3bffcb58-0013c69e" }],
    } as unknown as ConvertResult["nativeIdentity"],
    nativeOwnerCategories: [{ elementId: 1295966, categoryId: STAIRS }],
  };
}

test("header categories are kept for owners that are model elements", () => {
  const header = (elementId: number, categoryId: number | null, extra: Partial<ElementHeader> = {}): ElementHeader =>
    ({ elementId, categoryId, familyId: null, ownerViewId: null, designOptionId: null, ...extra });
  const headers = new Map([
    [1295966, header(1295966, STAIRS)],
    [1296001, header(1296001, -2_000_123)],
    [500, header(500, null)],
    [700, header(700, -2_000_279)],
    [1271877, header(1271877, STAIRS, { ownerViewId: 31 })],
  ]);
  assert.deepEqual(ownerHeaderCategories(stairResult().elementOwnership, headers), [{ elementId: 1295966, categoryId: STAIRS }]);
  assert.deepEqual(ownerHeaderCategories(undefined, headers), []);
});

test("the report lists an owner drawn only through its parts, and the plain manifest does not", () => {
  const result = stairResult();
  assert.equal(elementManifest(result).some((entry) => entry.elementId === 1295966), false);

  const { elements, ownerContainers } = reportElementManifest(result);
  assert.equal(ownerContainers, 1);
  assert.deepEqual(elements.map((entry) => entry.elementId), [501, 601, 701, 1271877, 1271900, 1295966, 1296001, 1296002, 1296003]);
  const stair = elements.find((entry) => entry.elementId === 1295966)!;
  assert.deepEqual(stair, {
    elementId: 1295966,
    uniqueId: "339ca8c6-010a-4ce4-b3ce-2ebd3bffcb58-0013c69e",
    displayed: false,
    category: { id: STAIRS, name: "Stairs", evidence: "element-header" },
    type: null,
    geometry: {
      source: "owned-elements",
      finalProvenance: "drawn-by-owned-elements",
      boundsFeet: { min: { x: -1, y: 0, z: 0 }, max: { x: 4, y: 20, z: 12 } },
      bodies: 0,
      nativeFaces: 0,
    },
    parameters: [],
    ownedElementIds: [1296001, 1296002, 1296003],
  });
  // A bounded helper that is not drawn names the parts that draw it.
  assert.deepEqual(elements.find((entry) => entry.elementId === 1271877)!.ownedElementIds, [1271900]);
  // Drawn entries are unchanged, and an owner of nothing drawn is not added.
  assert.equal(elements.find((entry) => entry.elementId === 1296001)!.ownedElementIds, undefined);
  // Owners without a stated model category are not added either.
  for (const owner of [500, 600, 700]) assert.equal(elements.some((entry) => entry.elementId === owner), false);

  const report = JSON.parse(makeReport(result, null)) as {
    elementManifest: { count: number; ownerContainerCount: number; elements: Array<{ elementId: number }> };
  };
  assert.equal(report.elementManifest.count, 8);
  assert.equal(report.elementManifest.ownerContainerCount, 1);
  assert.equal(report.elementManifest.elements.length, 9);
});

test("without persisted ownership the report manifest is the plain manifest", () => {
  const result = { ...stairResult(), elementOwnership: undefined };
  const { elements, ownerContainers } = reportElementManifest(result);
  assert.equal(ownerContainers, 0);
  assert.deepEqual(elements, elementManifest(result));
});
