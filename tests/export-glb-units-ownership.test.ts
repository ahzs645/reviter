import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { GLB_METRES_PER_FOOT, makeGlb } from "../lib/reviter/export-glb.ts";
import type { ConvertResult } from "../lib/reviter/types.ts";

/**
 * Two batches: the first holds two elements (90001, 90002) that share vertices 0 and 2,
 * the second carries no ownership. Positions are local Revit feet.
 */
function fixture(): ConvertResult {
  return {
    fileName: "units-ownership.rvt",
    method: "partition-bounds-recovery",
    origin: { x: 100, y: 200, z: 10 },
    warnings: [],
    decoderCoverage: {},
    meshes: [
      {
        name: "Walls",
        positions: Float32Array.from([
          0, 0, 0,
          10, 0, 0,
          10, 10, 0,
          0, 10, 0,
          20, 10, 0,
        ]),
        indices: Uint32Array.from([0, 1, 2, 2, 3, 0, 2, 4, 1]),
        colors: new Float32Array(15),
        elementIds: Uint32Array.from([90001, 90002, 90001]),
        materialIndex: 0,
      },
      {
        name: "Unowned",
        positions: Float32Array.from([0, 0, 5, 3, 0, 5, 0, 3, 5]),
        indices: Uint32Array.from([0, 1, 2]),
        colors: new Float32Array(9),
        materialIndex: 0,
      },
    ],
    materials: [{
      name: "Neutral fallback",
      baseColorLinear: [1, 1, 1, 1],
      metallic: 0,
      roughness: 1,
      doubleSided: true,
      source: "display-fallback",
      assignedElements: 0,
    }],
  } as unknown as ConvertResult;
}

type Accessor = { bufferView: number; componentType: number; count: number; type: string; byteOffset?: number };
type Document = {
  nodes: Array<{ name?: string; mesh?: number; children?: number[]; rotation?: number[]; scale?: number[] }>;
  scenes: Array<{ nodes: number[] }>;
  meshes: Array<{ primitives: Array<{
    attributes: Record<string, number>;
    indices: number;
    extensions?: { EXT_mesh_features?: { featureIds: Array<{ featureCount: number; attribute: number; label?: string }> } };
    extras?: Record<string, unknown>;
  }> }>;
  accessors: Accessor[];
  bufferViews: Array<{ byteOffset: number; byteLength: number }>;
  extensionsUsed?: string[];
  asset: Record<string, unknown>;
  extras: Record<string, unknown>;
};

function parse(glb: ArrayBuffer): { document: Document; binary: Uint8Array } {
  const bytes = new Uint8Array(glb);
  const view = new DataView(glb);
  assert.equal(view.getUint32(0, true), 0x46546c67);
  assert.equal(view.getUint32(8, true), bytes.byteLength);
  const jsonLength = view.getUint32(12, true);
  const document = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + jsonLength))) as Document;
  const binLength = view.getUint32(20 + jsonLength, true);
  return { document, binary: bytes.subarray(28 + jsonLength, 28 + jsonLength + binLength) };
}

function read(parsed: { document: Document; binary: Uint8Array }, index: number): number[] {
  const accessor = parsed.document.accessors[index]!;
  const view = parsed.document.bufferViews[accessor.bufferView]!;
  const width = accessor.type === "VEC3" ? 3 : 1;
  const start = parsed.binary.byteOffset + view.byteOffset + (accessor.byteOffset ?? 0);
  const length = accessor.count * width;
  const buffer = parsed.binary.buffer.slice(start, start + length * 4);
  return Array.from(accessor.componentType === 5_125 ? new Uint32Array(buffer) : new Float32Array(buffer));
}

test("the legacy Revit-feet layout is byte-identical to the export before units and ownership", () => {
  // SHA-256 of makeGlb(fixture()) at commit 507d996, before this change. The
  // indoor package scene and the source-inspection renderer read this layout
  // in feet, so it must not move.
  const legacy = new Uint8Array(makeGlb(fixture(), { layout: "legacy-revit-feet" }));
  assert.equal(createHash("sha256").update(legacy).digest("hex"), LEGACY_SHA256);
});

test("the default GLB is in metres: the root scales Revit feet by 0.3048 after Z-up to Y-up", () => {
  const parsed = parse(makeGlb(fixture()));
  const root = parsed.document.nodes[parsed.document.scenes[0]!.nodes[0]!]!;
  assert.equal(GLB_METRES_PER_FOOT, 0.3048);
  assert.deepEqual(root.scale, [0.3048, 0.3048, 0.3048]);
  assert.deepEqual(root.rotation, [-0.7071067811865476, 0, 0, 0.7071067811865476]);
  // A consumer applying the scene graph puts the 10 ft wall end at 3.048 m.
  const mesh = parsed.document.nodes.find((node) => node.name === "Walls")!;
  const positions = read(parsed, parsed.document.meshes[mesh.mesh!]!.primitives[0]!.attributes.POSITION!);
  const xs = positions.filter((_, index) => index % 3 === 0);
  assert.equal(Math.max(...xs) * root.scale![0]!, 20 * 0.3048);
  assert.equal(parsed.document.extras.lengthUnit, "metre");
  assert.equal(parsed.document.extras.sourceLengthUnit, "foot");
  assert.deepEqual(parsed.document.extras.originFeet, { x: 100, y: 200, z: 10 });
});

test("the default GLB keeps each triangle's Revit element through EXT_mesh_features", () => {
  const result = fixture();
  const parsed = parse(makeGlb(result));
  assert.deepEqual(parsed.document.extensionsUsed, ["EXT_mesh_features"]);
  const node = parsed.document.nodes.find((candidate) => candidate.name === "Walls")!;
  const primitive = parsed.document.meshes[node.mesh!]!.primitives[0]!;
  const features = primitive.extensions!.EXT_mesh_features!.featureIds[0]!;
  assert.equal(features.attribute, 0);
  assert.equal(features.featureCount, 2);
  const table = primitive.extras!.revitElementIds as number[];
  assert.equal(table.length, 2);

  const indices = read(parsed, primitive.indices);
  const featureIds = read(parsed, primitive.attributes._FEATURE_ID_0!);
  const positions = read(parsed, primitive.attributes.POSITION!);
  const source = result.meshes[0]!;
  assert.equal(indices.length, source.indices.length);
  for (let triangle = 0; triangle < indices.length / 3; triangle += 1) {
    const corners = [0, 1, 2].map((corner) => indices[triangle * 3 + corner]!);
    const owners = corners.map((vertex) => table[featureIds[vertex]!]);
    // Every corner of a triangle names the same element: the one the source assigned.
    assert.deepEqual(owners, [0, 1, 2].map(() => source.elementIds![triangle]));
    // And the triangle is the same points, in the same order.
    for (let corner = 0; corner < 3; corner += 1) {
      const from = source.indices[triangle * 3 + corner]! * 3;
      assert.deepEqual(positions.slice(corners[corner]! * 3, corners[corner]! * 3 + 3),
        Array.from(source.positions.subarray(from, from + 3)));
    }
  }
  // Vertices 0 and 2 were shared by both elements, so each is written twice.
  assert.equal(featureIds.length, 7);

  const unowned = parsed.document.nodes.find((candidate) => candidate.name === "Unowned")!;
  const plain = parsed.document.meshes[unowned.mesh!]!.primitives[0]!;
  assert.equal(plain.extensions, undefined);
  assert.equal(plain.attributes._FEATURE_ID_0, undefined);
});

test("ownership is written only when every triangle has an element id", () => {
  const result = fixture();
  result.meshes[0]!.elementIds = Uint32Array.from([90001, 90002]);
  const parsed = parse(makeGlb(result));
  assert.equal(parsed.document.extensionsUsed, undefined);
  for (const mesh of parsed.document.meshes) assert.equal(mesh.primitives[0]!.extensions, undefined);
});

test("every normal in the default GLB is unit length, as glTF requires", () => {
  const result = fixture();
  // A vertex no triangle uses, and a zero-area triangle.
  result.meshes[1]!.positions = Float32Array.from([0, 0, 5, 3, 0, 5, 0, 3, 5, 9, 9, 9, 1, 1, 5]);
  result.meshes[1]!.indices = Uint32Array.from([0, 1, 2, 4, 4, 4]);
  const parsed = parse(makeGlb(result));
  for (const mesh of parsed.document.meshes) {
    const normals = read(parsed, mesh.primitives[0]!.attributes.NORMAL!);
    for (let index = 0; index < normals.length; index += 3) {
      const length = Math.hypot(normals[index]!, normals[index + 1]!, normals[index + 2]!);
      assert.ok(Math.abs(length - 1) < 1e-6, `normal ${index / 3} has length ${length}`);
    }
  }
});

const LEGACY_SHA256 = "d9a5db9542ad47ae4d22520e0546e3289d94cc60e596c0badf2790972a4f3f65";
