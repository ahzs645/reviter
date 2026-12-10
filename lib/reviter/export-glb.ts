/** glTF 2.0 binary export of the recovered scene. */
import type { ConvertResult, MeshData } from "./types.ts";

/** glTF lengths are metres; Revit's internal length unit is the foot. */
export const GLB_METRES_PER_FOOT = 0.3048;

export type GlbExportOptions = {
  /**
   * `gltf` (default): a conforming glTF. The root node rotates Revit Z-up to
   * glTF Y-up and scales feet to metres, and each triangle keeps its Revit
   * element through `EXT_mesh_features` (`_FEATURE_ID_0` indexes the
   * primitive's `extras.revitElementIds`). Vertex positions stay the exact
   * Float32 local-feet values; only the root transform converts them.
   *
   * `legacy-revit-feet`: the earlier layout, byte for byte: local Revit feet
   * with only the axis rotation and no ownership. The indoor project package
   * scene and the source-inspection renderer place cameras in model feet and
   * read this layout, so they request it explicitly.
   */
  layout?: "gltf" | "legacy-revit-feet";
};

type OwnedVertices = {
  positions: Float32Array;
  indices: Uint32Array;
  /** One feature index per vertex, as glTF requires a float or small-int attribute. */
  featureIds: Float32Array;
  /** Feature index -> native Revit element id. */
  elementIds: number[];
  /** Feature index given to vertices no triangle references, if there are any. */
  nullFeatureId?: number;
};

/**
 * Per-vertex ownership for a batch whose triangles each carry an element id.
 * A vertex shared by triangles of different elements is written once per
 * element, so every corner of a triangle names that triangle's element; the
 * triangles keep their points and corner order.
 */
function ownedVertices(mesh: MeshData): OwnedVertices | undefined {
  const ids = mesh.elementIds;
  const triangles = mesh.indices.length / 3;
  if (!ids || !Number.isInteger(triangles) || ids.length !== triangles) return undefined;
  const vertexCount = mesh.positions.length / 3;
  const featureOf = new Map<number, number>();
  const elementIds: number[] = [];
  const assigned = new Int32Array(vertexCount).fill(-1);
  const copies = new Map<number, number>();
  const extraPositions: number[] = [];
  const extraFeatures: number[] = [];
  const indices = new Uint32Array(mesh.indices.length);
  for (let triangle = 0; triangle < triangles; triangle += 1) {
    const elementId = ids[triangle]!;
    let feature = featureOf.get(elementId);
    if (feature === undefined) {
      feature = elementIds.push(elementId) - 1;
      featureOf.set(elementId, feature);
    }
    for (let corner = 0; corner < 3; corner += 1) {
      const slot = triangle * 3 + corner;
      const vertex = mesh.indices[slot]!;
      if (assigned[vertex] === -1) assigned[vertex] = feature;
      if (assigned[vertex] === feature) {
        indices[slot] = vertex;
        continue;
      }
      const key = feature * vertexCount + vertex;
      let copy = copies.get(key);
      if (copy === undefined) {
        copy = vertexCount + extraFeatures.length;
        copies.set(key, copy);
        extraPositions.push(mesh.positions[vertex * 3]!, mesh.positions[vertex * 3 + 1]!, mesh.positions[vertex * 3 + 2]!);
        extraFeatures.push(feature);
      }
      indices[slot] = copy;
    }
  }
  // Float32 holds every feature index exactly only below 2^24.
  if (elementIds.length >= 2 ** 24) return undefined;
  let positions = mesh.positions;
  if (extraFeatures.length) {
    positions = new Float32Array(mesh.positions.length + extraPositions.length);
    positions.set(mesh.positions);
    positions.set(extraPositions, mesh.positions.length);
  }
  const featureIds = new Float32Array(vertexCount + extraFeatures.length);
  let unreferenced = false;
  for (let vertex = 0; vertex < vertexCount; vertex += 1) {
    if (assigned[vertex] === -1) unreferenced = true;
    featureIds[vertex] = assigned[vertex] === -1 ? elementIds.length : assigned[vertex]!;
  }
  featureIds.set(extraFeatures, vertexCount);
  return {
    positions,
    indices,
    featureIds,
    elementIds,
    ...(unreferenced ? { nullFeatureId: elementIds.length } : {}),
  };
}

function vectorExtents(values: Float32Array): { min: number[]; max: number[] } {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let index = 0; index < values.length; index += 3) {
    for (let axis = 0; axis < 3; axis += 1) {
      const value = values[index + axis]!;
      min[axis] = Math.min(min[axis]!, value);
      max[axis] = Math.max(max[axis]!, value);
    }
  }
  return { min, max };
}

/**
 * Area-weighted vertex normals. A vertex that no triangle with area reaches has
 * no normal: the legacy layout writes it as zero, which glTF forbids, so the
 * conforming layout writes the source up axis instead. Such vertices are not
 * drawn or lie only on zero-area triangles, so the choice is not visible.
 */
function vertexNormals(positions: Float32Array, indices: Uint32Array, unitFallback = false): Float32Array {
  const normals = new Float32Array(positions.length);
  for (let index = 0; index < indices.length; index += 3) {
    const ia = indices[index]! * 3;
    const ib = indices[index + 1]! * 3;
    const ic = indices[index + 2]! * 3;
    const abx = positions[ib]! - positions[ia]!;
    const aby = positions[ib + 1]! - positions[ia + 1]!;
    const abz = positions[ib + 2]! - positions[ia + 2]!;
    const acx = positions[ic]! - positions[ia]!;
    const acy = positions[ic + 1]! - positions[ia + 1]!;
    const acz = positions[ic + 2]! - positions[ia + 2]!;
    const nx = aby * acz - abz * acy;
    const ny = abz * acx - abx * acz;
    const nz = abx * acy - aby * acx;
    for (const vertex of [ia, ib, ic]) {
      normals[vertex] += nx;
      normals[vertex + 1] += ny;
      normals[vertex + 2] += nz;
    }
  }
  for (let index = 0; index < normals.length; index += 3) {
    const raw = Math.hypot(normals[index]!, normals[index + 1]!, normals[index + 2]!);
    if (unitFallback && !(raw > 0 && Number.isFinite(raw))) {
      normals[index] = 0;
      normals[index + 1] = 0;
      normals[index + 2] = 1;
      continue;
    }
    const length = raw || 1;
    normals[index] /= length;
    normals[index + 1] /= length;
    normals[index + 2] /= length;
  }
  return normals;
}

export function makeGlb(result: ConvertResult, options: GlbExportOptions = {}): ArrayBuffer {
  const legacy = options.layout === "legacy-revit-feet";
  let ownershipWritten = false;
  const binaryParts: Uint8Array[] = [];
  const bufferViews: Array<Record<string, number>> = [];
  const accessors: Array<Record<string, unknown>> = [];
  const meshes: Array<Record<string, unknown>> = [];
  const nodes: Array<Record<string, unknown>> = [];
  let binaryLength = 0;

  const addView = (array: Float32Array | Uint32Array, target: number): number => {
    const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
    const index = bufferViews.length;
    bufferViews.push({ buffer: 0, byteOffset: binaryLength, byteLength: bytes.byteLength, target });
    binaryParts.push(bytes);
    binaryLength += bytes.byteLength;
    return index;
  };

  for (const mesh of result.meshes) {
    if (!mesh.positions.length || !mesh.indices.length) continue;
    const owned = legacy ? undefined : ownedVertices(mesh);
    const positions = owned?.positions ?? mesh.positions;
    const triangleIndices = owned?.indices ?? mesh.indices;
    const positionView = addView(positions, 34_962);
    const normalView = addView(vertexNormals(positions, triangleIndices, !legacy), 34_962);
    const indexView = addView(triangleIndices, 34_963);
    const featureView = owned ? addView(owned.featureIds, 34_962) : undefined;
    const extents = vectorExtents(positions);
    const positionAccessor = accessors.push({
      bufferView: positionView,
      componentType: 5_126,
      count: positions.length / 3,
      type: "VEC3",
      min: extents.min,
      max: extents.max,
    }) - 1;
    const indexAccessor = accessors.push({
      bufferView: indexView,
      componentType: 5_125,
      count: triangleIndices.length,
      type: "SCALAR",
    }) - 1;
    const normalAccessor = accessors.push({
      bufferView: normalView,
      componentType: 5_126,
      count: positions.length / 3,
      type: "VEC3",
    }) - 1;
    const featureAccessor = featureView === undefined ? undefined : accessors.push({
      bufferView: featureView,
      componentType: 5_126,
      count: owned!.featureIds.length,
      type: "SCALAR",
    }) - 1;
    if (owned) ownershipWritten = true;
    const materialExtras = mesh.nativeMaterialElementId == null
      ? undefined
      : {
          revitMaterialElementId: mesh.nativeMaterialElementId,
          evidence: "persisted-face-material",
        };
    const meshIndex = meshes.push({
      name: mesh.name,
      primitives: [{
        attributes: featureAccessor === undefined
          ? { POSITION: positionAccessor, NORMAL: normalAccessor }
          : { POSITION: positionAccessor, NORMAL: normalAccessor, _FEATURE_ID_0: featureAccessor },
        indices: indexAccessor,
        material: Math.min(mesh.materialIndex, Math.max(0, result.materials.length - 1)),
        ...(owned
          ? {
              extensions: {
                EXT_mesh_features: {
                  featureIds: [{
                    featureCount: owned.elementIds.length,
                    attribute: 0,
                    label: "revitElement",
                    ...(owned.nullFeatureId === undefined ? {} : { nullFeatureId: owned.nullFeatureId }),
                  }],
                },
              },
            }
          : {}),
        ...(materialExtras || owned
          ? { extras: { ...materialExtras, ...(owned ? { revitElementIds: owned.elementIds } : {}) } }
          : {}),
      }],
    }) - 1;
    nodes.push({ name: mesh.name, mesh: meshIndex });
  }
  const meshNodes = nodes.map((_, index) => index);
  const rootNode = nodes.push(legacy
    ? {
        name: "Revit Z-up to glTF Y-up",
        rotation: [-0.7071067811865476, 0, 0, 0.7071067811865476],
        children: meshNodes,
      }
    : {
        name: "Revit feet Z-up to glTF metres Y-up",
        rotation: [-0.7071067811865476, 0, 0, 0.7071067811865476],
        scale: [GLB_METRES_PER_FOOT, GLB_METRES_PER_FOOT, GLB_METRES_PER_FOOT],
        children: meshNodes,
      }) - 1;

  const binary = new Uint8Array(binaryLength);
  let binaryOffset = 0;
  for (const part of binaryParts) {
    binary.set(part, binaryOffset);
    binaryOffset += part.byteLength;
  }
  const document = {
    asset: { version: "2.0", generator: "Reviter client-only RVT converter" },
    ...(ownershipWritten ? { extensionsUsed: ["EXT_mesh_features"] } : {}),
    scene: 0,
    scenes: [{ name: result.fileName, nodes: [rootNode] }],
    nodes,
    meshes,
    materials: result.materials.map((material) => ({
      name: material.name,
      pbrMetallicRoughness: {
        baseColorFactor: material.baseColorLinear,
        metallicFactor: material.metallic,
        roughnessFactor: material.roughness,
      },
      doubleSided: material.doubleSided,
      ...(material.baseColorLinear[3] < 1 ? { alphaMode: "BLEND" } : {}),
      extras: {
        source: material.source,
        assignedElements: material.assignedElements,
      },
    })),
    buffers: [{ byteLength: binary.byteLength }],
    bufferViews,
    accessors,
    extras: {
      sourceFile: result.fileName,
      method: result.method,
      originFeet: result.origin,
      sourceUpAxis: "Z",
      gltfUpAxis: "Y",
      ...(legacy
        ? {}
        : {
            lengthUnit: "metre",
            sourceLengthUnit: "foot",
            metresPerSourceUnit: GLB_METRES_PER_FOOT,
            elementOwnership: ownershipWritten
              ? "EXT_mesh_features: _FEATURE_ID_0 indexes the primitive's extras.revitElementIds"
              : "none: no batch carried one element id per triangle",
          }),
      warnings: result.warnings,
      decoderCoverage: result.decoderCoverage,
    },
  };
  const json = new TextEncoder().encode(JSON.stringify(document));
  const jsonLength = Math.ceil(json.byteLength / 4) * 4;
  const binLength = Math.ceil(binary.byteLength / 4) * 4;
  const output = new Uint8Array(12 + 8 + jsonLength + 8 + binLength);
  const view = new DataView(output.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, output.byteLength, true);
  view.setUint32(12, jsonLength, true);
  view.setUint32(16, 0x4e4f534a, true);
  output.fill(0x20, 20, 20 + jsonLength);
  output.set(json, 20);
  const binHeader = 20 + jsonLength;
  view.setUint32(binHeader, binLength, true);
  view.setUint32(binHeader + 4, 0x004e4942, true);
  output.set(binary, binHeader + 8);
  return output.buffer;
}
