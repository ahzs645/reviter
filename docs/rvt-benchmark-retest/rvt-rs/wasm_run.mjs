// Retest of the benchmark's wasm_smoke.mjs against a from-source rvt-wasm build.
// usage: node --max-old-space-size=2560 wasm_run.mjs PKG_DIR INPUT.rvt OUTDIR
// PKG_DIR is `wasm-bindgen --target nodejs --out-name rvt` output.
// Same calls and limits as the benchmark; writes wasm-summary.json,
// wasm-entity-source-ids.json, wasm-diagnostics.json, wasm-model.glb.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';

const [pkg, input, outdir] = process.argv.slice(2);
const rvt = createRequire(import.meta.url)(path.resolve(pkg, 'rvt.js'));
fs.mkdirSync(outdir, { recursive: true });
const encode = (value) => JSON.stringify(value, (_k, v) =>
  v instanceof Map ? Object.fromEntries(v) : typeof v === 'bigint' ? String(v) : v, 2);
const wasmBytes = fs.readFileSync(path.resolve(pkg, 'rvt_bg.wasm'));
const state = { input, node_version: process.version,
  wasm_sha256: crypto.createHash('sha256').update(wasmBytes).digest('hex'),
  old_open_api_available: typeof rvt.openRvtBytesWithDiagnosticsModeAndLimits === 'function',
  current_open_api_available: typeof rvt.openRvtBytesWithDiagnosticsModeAndOpenLimits === 'function',
  limits: { maxStreamBytes: 268435456, maxInflateBytes: 268435456, savedMeshes: true }, stages: [] };
const save = () => fs.writeFileSync(path.join(outdir, 'wasm-summary.json'), encode(state));
function stage(name, action) {
  state.active_stage = name; save();
  const start = performance.now();
  try {
    const value = action();
    state.stages.push({ name, status: 'success', seconds: (performance.now() - start) / 1000,
      process_memory: process.memoryUsage() });
    save(); return value;
  } catch (error) {
    state.stages.push({ name, status: 'error', seconds: (performance.now() - start) / 1000, error: String(error) });
    state.error = String(error); save(); throw error;
  }
}
try {
  const bytes = fs.readFileSync(input);
  state.input_sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  state.quick_summary = stage('quickSummary', () => rvt.quickSummary(bytes));
  // Unknown limit fields must throw (report claim); record that before the real open.
  try { rvt.openRvtBytesWithDiagnosticsModeAndOpenLimits(bytes, 'geometry', { bogusOption: 1 }); state.unknown_limit_rejected = false; }
  catch (e) { state.unknown_limit_rejected = String(e).slice(0, 300); }
  const opened = stage('open_geometry', () =>
    rvt.openRvtBytesWithDiagnosticsModeAndOpenLimits(bytes, 'geometry', state.limits));
  state.diagnostics_exported = opened.diagnostics?.exported;
  state.diagnostics_decoded = opened.diagnostics?.decoded;
  const ids = opened.model.entities.flatMap((e, i) => e.kind === 'BuildingElement'
    ? [{ entity_index: i, name: e.name, ifc_type: e.ifc_type,
         source_element_id: e.type_guid && /^\d+$/.test(e.type_guid) ? Number(e.type_guid) : null }] : []);
  fs.writeFileSync(path.join(outdir, 'wasm-entity-source-ids.json'), encode(ids));
  fs.writeFileSync(path.join(outdir, 'wasm-diagnostics.json'), encode(opened.diagnostics));
  stage('buildSceneGraph', () => rvt.buildSceneGraph(opened.model));
  const glb = stage('modelToGlb', () => rvt.modelToGlb(opened.model));
  fs.writeFileSync(path.join(outdir, 'wasm-model.glb'), glb);
  state.glb_bytes = glb.length;
  state.glb_sha256 = crypto.createHash('sha256').update(glb).digest('hex');
  state.status = 'success'; state.active_stage = null; save();
  console.log(encode({ status: state.status, stages: state.stages.map(s => [s.name, s.seconds.toFixed(2)]),
    glb_bytes: glb.length, decoded: state.diagnostics_decoded?.production_walker_elements,
    exported: state.diagnostics_exported?.building_elements,
    geometry: state.diagnostics_exported?.building_elements_with_geometry }));
} catch (error) {
  state.status = 'error'; save(); console.error(error); process.exitCode = 1;
}
