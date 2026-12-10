/**
 * The December 2026 reader benchmark, measured against Autodesk's own exports.
 *
 * The reference is the Autodesk Model Derivative output for each model: a GLB
 * whose mesh nodes carry `extras.autodeskDbId`, and the SVF property database
 * that maps each dbId to its Revit `ElementId` and category. An element is
 * "visible" in the reference when at least one of its triangles is drawn, and
 * its extent is the box of the vertices its triangles use, in the GLB's frame
 * (metres, Y up). This is a TypeScript port of
 * `docs/rvt-benchmark-retest/reviter/reference_ids.py` and `glb_units.mjs`.
 *
 * Reviter's side is measured twice: from the conversion's own per-triangle
 * `elementIds` and the Float32 positions `makeGlb` writes (feet, Z up), which
 * is the geometry a user sees, and from the bounds the report's element
 * manifest records, which is what a consumer of the report reads.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { gunzipSync, unzipSync } from "fflate";

import { convertRvtBytes } from "../../lib/reviter/convert.ts";
import { reportElementManifest } from "../../lib/reviter/export-report.ts";
import type { ConvertResult } from "../../lib/reviter/types.ts";

export const BENCHMARK_TOLERANCE_METRES = 0.05;
const FOOT = 0.3048;

/** Paths below the shared "UNBC BIM" input folder. */
export const BENCHMARK_MODELS = {
  rac: {
    rvt: "Autodesk Models/RAC Basic Sample Project/racbasicsampleproject.rvt",
    glb: "Autodesk Models/RAC Basic Sample Project/racbasicsampleproject-autodesk.glb",
    svf: "Autodesk Models/RAC Basic Sample Project/racbasicsampleproject-svf.zip",
  },
  school: {
    rvt: "Autodesk Models/Technical School/Technicalschoolcurrentm.rvt",
    glb: "Autodesk Models/Technical School/Technicalschoolcurrentm-autodesk.glb",
    svf: "Autodesk Models/Technical School/Technicalschoolcurrentm-autodesk-svf.zip",
  },
  snowdon: {
    rvt: "Autodesk Models/Snowdon Towers - Coord Arch Walls/Snowdon Towers Sample Architectural.rvt",
    glb: "Autodesk Models/Snowdon Towers - Coord Arch Walls/Snowdon-Towers-Architectural-Coord-Arch-Walls-autodesk.glb",
    svf: "Autodesk Models/Snowdon Towers - Coord Arch Walls/Snowdon-Towers-Architectural-Coord-Arch-Walls-svf.zip",
  },
  unbc: {
    rvt: "UNBC Model - 2026-06-30 - FINAL (Fixed Library) (1).rvt",
    glb: "Autodesk Models/UNBC - Fixed Library/UNBC-Model-2026-06-30-FINAL-Fixed-Library-autodesk.glb",
    svf: "Autodesk Models/UNBC - Fixed Library/UNBC-Model-2026-06-30-FINAL-Fixed-Library-svf.zip",
  },
} as const;

export type BenchmarkModel = keyof typeof BENCHMARK_MODELS;

/** Conversion options the benchmark used. */
export const BENCHMARK_CONVERSION = { maxSegments: 12000, maxNativeMeshBytes: 256 << 20 };

export type ReferenceElement = { category: string | null; min: [number, number, number]; max: [number, number, number] };

type Gltf = {
  scene?: number;
  scenes: Array<{ nodes: number[] }>;
  nodes: Array<{
    mesh?: number;
    children?: number[];
    matrix?: number[];
    translation?: number[];
    rotation?: number[];
    scale?: number[];
    extras?: { autodeskDbId?: number };
  }>;
  meshes: Array<{ primitives: Array<{ mode?: number; indices?: number; attributes: { POSITION: number } }> }>;
  accessors: Array<{ bufferView: number; byteOffset?: number; componentType: number; count: number; type: string }>;
  bufferViews: Array<{ byteOffset?: number; byteStride?: number }>;
};

function readGlb(bytes: Uint8Array): { doc: Gltf; binary: Uint8Array } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== 0x46546c67 || view.getUint32(4, true) !== 2 || view.getUint32(8, true) !== bytes.length) {
    throw new Error("not a GLB 2.0 file");
  }
  let doc: Gltf | undefined;
  let binary: Uint8Array | undefined;
  for (let at = 12; at < bytes.length; ) {
    const length = view.getUint32(at, true);
    const type = view.getUint32(at + 4, true);
    const chunk = bytes.subarray(at + 8, at + 8 + length);
    if (type === 0x4e4f534a) doc = JSON.parse(new TextDecoder().decode(chunk)) as Gltf;
    else if (type === 0x004e4942) binary = chunk;
    at += 8 + length;
  }
  if (!doc || !binary) throw new Error("GLB lacks a JSON or BIN chunk");
  return { doc, binary };
}

const COMPONENT_BYTES: Record<number, number> = { 5121: 1, 5123: 2, 5125: 4, 5126: 4 };

function readAccessor(doc: Gltf, binary: Uint8Array, index: number): { values: Float64Array; width: number } {
  const accessor = doc.accessors[index]!;
  const view = doc.bufferViews[accessor.bufferView]!;
  const width = accessor.type === "VEC3" ? 3 : accessor.type === "SCALAR" ? 1 : 0;
  const size = COMPONENT_BYTES[accessor.componentType];
  if (!width || !size) throw new Error(`unsupported accessor ${accessor.type}/${accessor.componentType}`);
  const start = (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
  const stride = view.byteStride ?? size * width;
  const data = new DataView(binary.buffer, binary.byteOffset, binary.byteLength);
  const values = new Float64Array(accessor.count * width);
  for (let i = 0; i < accessor.count; i += 1) {
    for (let k = 0; k < width; k += 1) {
      const at = start + i * stride + k * size;
      values[i * width + k] =
        accessor.componentType === 5126 ? data.getFloat32(at, true)
        : accessor.componentType === 5125 ? data.getUint32(at, true)
        : accessor.componentType === 5123 ? data.getUint16(at, true)
        : data.getUint8(at);
    }
  }
  return { values, width };
}

/** Column-major 4×4, as glTF stores it. */
type Matrix = Float64Array;

function nodeMatrix(node: Gltf["nodes"][number]): Matrix {
  if (node.matrix) return Float64Array.from(node.matrix);
  const [x, y, z, w] = node.rotation ?? [0, 0, 0, 1];
  const [sx, sy, sz] = node.scale ?? [1, 1, 1];
  const [tx, ty, tz] = node.translation ?? [0, 0, 0];
  return Float64Array.from([
    (1 - 2 * (y! * y! + z! * z!)) * sx!, (2 * (x! * y! + z! * w!)) * sx!, (2 * (x! * z! - y! * w!)) * sx!, 0,
    (2 * (x! * y! - z! * w!)) * sy!, (1 - 2 * (x! * x! + z! * z!)) * sy!, (2 * (y! * z! + x! * w!)) * sy!, 0,
    (2 * (x! * z! + y! * w!)) * sz!, (2 * (y! * z! - x! * w!)) * sz!, (1 - 2 * (x! * x! + y! * y!)) * sz!, 0,
    tx!, ty!, tz!, 1,
  ]);
}

function multiply(a: Matrix, b: Matrix): Matrix {
  const out = new Float64Array(16);
  for (let c = 0; c < 4; c += 1) {
    for (let r = 0; r < 4; r += 1) {
      let sum = 0;
      for (let k = 0; k < 4; k += 1) sum += a[k * 4 + r]! * b[c * 4 + k]!;
      out[c * 4 + r] = sum;
    }
  }
  return out;
}

/** dbId → [Revit element id, category] from the SVF property database. */
export function svfElementIds(svfZip: Uint8Array): Map<number, { elementId: string; category: string | null }> {
  const wanted = (name: string) => name.endsWith("objects_attrs.json.gz") || name.endsWith("objects_offs.json.gz")
    || name.endsWith("objects_avs.json.gz") || name.endsWith("objects_vals.json.gz");
  const files = unzipSync(svfZip, { filter: (file) => wanted(file.name) });
  const get = (suffix: string): unknown[] => {
    const name = Object.keys(files).find((entry) => entry.endsWith(suffix));
    if (!name) throw new Error(`SVF zip lacks ${suffix}`);
    return JSON.parse(new TextDecoder().decode(gunzipSync(files[name]!))) as unknown[];
  };
  const attrs = get("objects_attrs.json.gz");
  const offs = get("objects_offs.json.gz") as number[];
  const avs = get("objects_avs.json.gz") as number[];
  const vals = get("objects_vals.json.gz");
  const idAttrs = new Set<number>();
  const categoryAttrs = new Set<number>();
  attrs.forEach((attr, index) => {
    if (!Array.isArray(attr) || !attr.length) return;
    if (attr[0] === "ElementId") idAttrs.add(index);
    else if (attr[0] === "Category") categoryAttrs.add(index);
  });
  const out = new Map<number, { elementId: string; category: string | null }>();
  for (let dbId = 1; dbId < offs.length; dbId += 1) {
    const start = offs[dbId]! * 2;
    const stop = dbId + 1 < offs.length ? offs[dbId + 1]! * 2 : avs.length;
    let elementId: string | undefined;
    let category: string | null = null;
    for (let k = start; k < stop; k += 2) {
      if (idAttrs.has(avs[k]!)) elementId = String(vals[avs[k + 1]!]);
      else if (categoryAttrs.has(avs[k]!)) category = String(vals[avs[k + 1]!]);
    }
    if (elementId && /^\d+$/.test(elementId)) out.set(dbId, { elementId, category });
  }
  return out;
}

/** Visible reference elements with their extents (metres, glTF Y up). */
export function autodeskReference(glbBytes: Uint8Array, svfZip: Uint8Array): Map<string, ReferenceElement> {
  const { doc, binary } = readGlb(glbBytes);
  const properties = svfElementIds(svfZip);
  const elements = new Map<string, ReferenceElement>();
  const identity = Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const stack: Array<[number, Matrix]> = doc.scenes[doc.scene ?? 0]!.nodes.map((node) => [node, identity]);
  while (stack.length) {
    const [index, parent] = stack.pop()!;
    const node = doc.nodes[index]!;
    const world = multiply(parent, nodeMatrix(node));
    const hit = node.extras?.autodeskDbId === undefined ? undefined : properties.get(node.extras.autodeskDbId);
    if (node.mesh !== undefined && hit) {
      for (const primitive of doc.meshes[node.mesh]!.primitives) {
        if ((primitive.mode ?? 4) !== 4) continue;
        const positions = readAccessor(doc, binary, primitive.attributes.POSITION).values;
        let used: Iterable<number>;
        if (primitive.indices !== undefined) {
          const indices = readAccessor(doc, binary, primitive.indices).values;
          if (indices.length < 3) continue;
          used = new Set(indices);
        } else {
          used = Array.from({ length: positions.length / 3 }, (_, i) => i);
        }
        let element = elements.get(hit.elementId);
        if (!element) {
          element = { category: hit.category, min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
          elements.set(hit.elementId, element);
        }
        for (const vertex of used) {
          const x = positions[vertex * 3]!;
          const y = positions[vertex * 3 + 1]!;
          const z = positions[vertex * 3 + 2]!;
          for (let axis = 0; axis < 3; axis += 1) {
            const value = world[axis]! * x + world[4 + axis]! * y + world[8 + axis]! * z + world[12 + axis]!;
            if (value < element.min[axis]!) element.min[axis] = value;
            if (value > element.max[axis]!) element.max[axis] = value;
          }
        }
      }
    }
    for (const child of node.children ?? []) stack.push([child, world]);
  }
  return elements;
}

/** Each element's extent from the triangles it owns, in feet (Revit Z up). */
export function drawnExtents(result: ConvertResult): Map<string, [number, number, number]> {
  const boxes = new Map<string, Float64Array>();
  for (const mesh of result.meshes) {
    if (!mesh.elementIds) continue;
    for (let triangle = 0; triangle < mesh.indices.length / 3; triangle += 1) {
      const id = String(mesh.elementIds[triangle]);
      let box = boxes.get(id);
      if (!box) boxes.set(id, (box = Float64Array.from([Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity])));
      for (let corner = 0; corner < 3; corner += 1) {
        const vertex = mesh.indices[triangle * 3 + corner]! * 3;
        for (let axis = 0; axis < 3; axis += 1) {
          const value = mesh.positions[vertex + axis]!;
          if (value < box[axis]!) box[axis] = value;
          if (value > box[axis + 3]!) box[axis + 3] = value;
        }
      }
    }
  }
  return new Map([...boxes].map(([id, box]) => [id, [box[3]! - box[0]!, box[4]! - box[1]!, box[5]! - box[2]!]]));
}

/** Largest per-axis extent difference in metres; Revit (x, y, z up) maps to glTF (x, y up, z). */
function extentDifference(feet: readonly number[], element: ReferenceElement): number {
  const ours = [feet[0]! * FOOT, feet[2]! * FOOT, feet[1]! * FOOT];
  return Math.max(...ours.map((value, axis) => Math.abs(value - (element.max[axis]! - element.min[axis]!))));
}

export type BenchmarkMeasurement = {
  model: BenchmarkModel;
  sourceSha256: string;
  referenceVisibleIds: number;
  /** Reference ids Reviter draws at least one triangle for. */
  directMatches: number;
  within5cm: number;
  /** Reference ids Reviter draws nothing for, with the reference category. */
  missing: Record<string, string | null>;
  /** Missing ids that still have an entry in the report's element manifest. */
  missingInReportManifest: string[];
  /** Drawn ids whose largest extent difference exceeds 5 cm, with that difference in millimetres. */
  outsideTolerance: Record<string, { mm: number; category: string | null }>;
  /** The same comparison made with the bounds the report's manifest records for each drawn element. */
  manifestBounds: {
    compared: number;
    within5cm: number;
    /** Ids outside 5 cm, with the difference in millimetres. */
    outsideTolerance: Record<string, number>;
  };
};

/** Converts one model and measures it against its Autodesk reference. */
export function measureBenchmarkModel(inputs: string, model: BenchmarkModel): BenchmarkMeasurement {
  const paths = BENCHMARK_MODELS[model];
  const source = new Uint8Array(readFileSync(join(inputs, paths.rvt)));
  const reference = autodeskReference(
    new Uint8Array(readFileSync(join(inputs, paths.glb))),
    new Uint8Array(readFileSync(join(inputs, paths.svf))),
  );
  const result = convertRvtBytes(source, basename(paths.rvt), BENCHMARK_CONVERSION);
  if (!result.ok) throw new Error(`${model}: conversion failed: ${result.error}`);
  const drawn = drawnExtents(result);
  const manifest = new Map(reportElementManifest(result).elements.map((entry) => [String(entry.elementId), entry]));

  const missing: Record<string, string | null> = {};
  const outsideTolerance: BenchmarkMeasurement["outsideTolerance"] = {};
  const manifestBounds: BenchmarkMeasurement["manifestBounds"] = { compared: 0, within5cm: 0, outsideTolerance: {} };
  let directMatches = 0;
  let within5cm = 0;
  for (const [id, element] of [...reference].sort((a, b) => Number(a[0]) - Number(b[0]))) {
    const extent = drawn.get(id);
    if (!extent) {
      missing[id] = element.category;
      continue;
    }
    directMatches += 1;
    const difference = extentDifference(extent, element);
    if (difference <= BENCHMARK_TOLERANCE_METRES) within5cm += 1;
    else outsideTolerance[id] = { mm: Math.round(difference * 1000), category: element.category };

    const entry = manifest.get(id);
    if (!entry?.displayed) continue;
    const { min, max } = entry.geometry.boundsFeet;
    const recorded = extentDifference([max.x - min.x, max.y - min.y, max.z - min.z], element);
    manifestBounds.compared += 1;
    if (recorded <= BENCHMARK_TOLERANCE_METRES) manifestBounds.within5cm += 1;
    else manifestBounds.outsideTolerance[id] = Math.round(recorded * 1000);
  }
  return {
    model,
    sourceSha256: createHash("sha256").update(source).digest("hex"),
    referenceVisibleIds: reference.size,
    directMatches,
    within5cm,
    missing,
    missingInReportManifest: Object.keys(missing).filter((id) => manifest.has(id)),
    outsideTolerance,
    manifestBounds,
  };
}
