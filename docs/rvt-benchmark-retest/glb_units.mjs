// Per-element unit test of the exact vertex data makeGlb writes.
// For each element, take the triangles it owns (MeshData.elementIds), compute
// its extent from the same Float32 positions the GLB stores, and compare with
// the Autodesk reference extent (metres) under scale 1 and scale 0.3048.
import { readFileSync, writeFileSync } from 'node:fs';
import { convertRvtBytes } from '../../lib/reviter/convert.ts';

const [input, refJson, out] = process.argv.slice(2);
const ref = JSON.parse(readFileSync(refJson, 'utf8')); // {id: [dx,dy,dz] metres, glTF Y-up}
const r = convertRvtBytes(new Uint8Array(readFileSync(input)), 'x.rvt', { maxSegments: 12000, maxNativeMeshBytes: 256 << 20 }, () => {});
if (!r.ok) throw new Error(r.error);
const box = new Map();
let withIds = 0, without = 0;
for (const m of r.meshes) {
  if (!m.elementIds) { without++; continue; }
  withIds++;
  for (let t = 0; t < m.indices.length / 3; t++) {
    const id = String(m.elementIds[t]);
    let b = box.get(id);
    if (!b) box.set(id, (b = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]));
    for (let k = 0; k < 3; k++) {
      const v = m.indices[t * 3 + k] * 3;
      for (let a = 0; a < 3; a++) {
        const p = m.positions[v + a];
        if (p < b[a]) b[a] = p;
        if (p > b[a + 3]) b[a + 3] = p;
      }
    }
  }
}
const tally = { scale1: 0, scale03048: 0, compared: 0 };
for (const [id, d] of Object.entries(ref)) {
  const b = box.get(id);
  if (!b) continue;
  // Revit Z-up local -> glTF Y-up: (x, z, y) extents
  const dims = [b[3] - b[0], b[5] - b[2], b[4] - b[1]];
  tally.compared++;
  if (dims.every((v, i) => Math.abs(v - d[i]) <= 0.05)) tally.scale1++;
  if (dims.every((v, i) => Math.abs(v * 0.3048 - d[i]) <= 0.05)) tally.scale03048++;
}
const res = { meshesWithElementIds: withIds, meshesWithout: without, elementsWithTriangles: box.size, ...tally };
writeFileSync(out, JSON.stringify(res, null, 1));
console.log(JSON.stringify(res));
