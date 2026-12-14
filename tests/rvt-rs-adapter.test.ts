import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  CURRENT_RVT_RS,
  openWithCurrentRvtRs,
  RvtRsOptionError,
  validateRvtRsOpenLimits,
  type CurrentRvtRsModule,
} from "../lib/reviter/rvt-rs-adapter.ts";
import { enrichConvertResultWithStandardsReader, geometryFingerprint, readStandardsEvidence, type RvtWasmModule } from "../lib/reviter/standards-reader.ts";
import { convertRvtBytes } from "../lib/reviter/convert.ts";
import { buildModel, richSpec } from "./rich-rvt-fixture.ts";

const vendor = new URL("../lib/rvt-rs/", import.meta.url);

test("rvt-rs options are checked by name and type before the reader sees them", () => {
  assert.deepEqual(validateRvtRsOpenLimits(undefined), {});
  assert.deepEqual(validateRvtRsOpenLimits({ maxInflateBytes: 1024, savedMeshes: false, phase: "New Construction" }), {
    maxInflateBytes: 1024,
    savedMeshes: false,
    phase: "New Construction",
  });
  // rvt-rs 0.29 itself ignores this misspelling and opens with its default limit.
  assert.throws(() => validateRvtRsOpenLimits({ maxInflatebytes: 1024 }), (e) => e instanceof RvtRsOptionError && /maxInflatebytes/.test(e.message));
  assert.throws(() => validateRvtRsOpenLimits({ max_inflate_bytes: 1024 }), RvtRsOptionError);
  assert.throws(() => validateRvtRsOpenLimits({ maxStreamBytes: 1.5 }), RvtRsOptionError);
  assert.throws(() => validateRvtRsOpenLimits({ maxStreamBytes: -1 }), RvtRsOptionError);
  assert.throws(() => validateRvtRsOpenLimits({ maxStreamBytes: "1024" }), RvtRsOptionError);
  assert.throws(() => validateRvtRsOpenLimits({ largeModel: 1 }), RvtRsOptionError);
  assert.throws(() => validateRvtRsOpenLimits({ phase: 2.5 }), RvtRsOptionError);
  assert.throws(() => validateRvtRsOpenLimits([]), RvtRsOptionError);
  const calls: unknown[] = [];
  const stub = { openRvtBytesWithDiagnosticsModeAndOpenLimits: (...args: unknown[]) => (calls.push(args), {}) } as unknown as CurrentRvtRsModule;
  assert.throws(() => openWithCurrentRvtRs(stub, new Uint8Array(), "scaffold", { maxInflatebytes: 1 } as never), RvtRsOptionError);
  assert.throws(() => openWithCurrentRvtRs(stub, new Uint8Array(), "scafold" as never), RvtRsOptionError);
  assert.equal(calls.length, 0);
});

test("the bundled current rvt-rs is the pinned, unpatched WebAssembly build", () => {
  const provenance = JSON.parse(readFileSync(new URL("provenance.json", vendor), "utf8"));
  assert.equal(provenance.commit, CURRENT_RVT_RS.commit);
  assert.equal(provenance.packageVersion, CURRENT_RVT_RS.packageVersion);
  assert.equal(provenance.target, "wasm32-unknown-unknown");
  assert.equal(provenance.bindgenTarget, "web");
  assert.deepEqual(provenance.localPatches, []);
  for (const [file, sha256] of Object.entries(provenance.hashes)) {
    assert.equal(createHash("sha256").update(readFileSync(new URL(file, vendor))).digest("hex"), sha256, file);
  }
  assert.match(readFileSync(new URL("LICENSE", vendor), "utf8"), /Apache License/);
  assert.ok(readFileSync(new URL("NOTICE", vendor), "utf8").length > 0);
});

function legacyReader(version: number): () => Promise<RvtWasmModule> {
  return async () => ({
    default: async () => undefined,
    quickSummary: () => ({ version, class_name_count: 42 }),
    openRvtBytesWithDiagnosticsModeAndLimits: () => assert.fail("the 0.4.0 reader must not open a 2027 file"),
  });
}

function currentReader(onOpen?: () => void) {
  const calls: Array<{ mode: string; limits: unknown }> = [];
  const reader: CurrentRvtRsModule = {
    default: async () => undefined,
    quickSummary: () => ({ version: 2027 }),
    openRvtBytesWithDiagnosticsModeAndOpenLimits: (_bytes, mode, limits) => {
      calls.push({ mode, limits });
      onOpen?.();
      return {
        model: { materials: [{ name: "Current reader evidence", color_packed: 0x123456 }], elements: [{ id: 1 }] },
        diagnostics: { input: { revit_version: 2027 }, decoded: { production_walker_elements: 7 }, warnings: [] },
      };
    },
  };
  return { load: async () => reader, calls };
}

test("Revit 2027 is enriched by the current rvt-rs, without its model or saved meshes", async () => {
  const current = currentReader();
  const evidence = await readStandardsEvidence(new Uint8Array(), legacyReader(2027), current.load);
  assert.deepEqual(current.calls, [{ mode: "scaffold", limits: { savedMeshes: false } }]);
  assert.equal(evidence.diagnostics.available, true);
  assert.equal(evidence.diagnostics.supportedVersion, true);
  assert.equal(evidence.diagnostics.productionElements, 7);
  assert.match(evidence.diagnostics.summary, /rvt-rs 0\.29\.0/);
  assert.equal(evidence.materials.length, 1);
  assert.equal(evidence.sourceModel, undefined, "the 0.4.0 element decoders must not read the current model");
});

test("enrichment of a 2027 model leaves its geometry fingerprint unchanged, and refuses a change", async () => {
  const input = buildModel(richSpec());
  const result = convertRvtBytes(input, "model.rvt");
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const before = geometryFingerprint(result);
  await enrichConvertResultWithStandardsReader(result, input, legacyReader(2027), currentReader().load);
  assert.equal(geometryFingerprint(result), before);
  assert.equal(result.standardsReaderMaterials?.[0]?.name, "Current reader evidence");

  const tampering = currentReader(() => {
    result.bbox = { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 1, z: 1 } };
  });
  await assert.rejects(enrichConvertResultWithStandardsReader(result, input, legacyReader(2027), tampering.load), /changed the scene geometry/);
});

const inputs = process.env.RVT_BENCHMARK_INPUTS;
const school = inputs ? join(inputs, "Autodesk Models/Technical School/Technicalschoolcurrentm.rvt") : "";
test("the real current reader opens a model through the adapter", { skip: !existsSync(school) && "set RVT_BENCHMARK_INPUTS to run" }, async () => {
  const reader = (await import("../lib/rvt-rs/rvt.js")) as unknown as CurrentRvtRsModule;
  await reader.default({ module_or_path: readFileSync(new URL("rvt_bg.wasm", vendor)) });
  const bytes = new Uint8Array(readFileSync(school));
  assert.throws(() => openWithCurrentRvtRs(reader, bytes, "scaffold", { maxInflatebytes: 1 } as never), RvtRsOptionError);
  const result = openWithCurrentRvtRs(reader, bytes, "scaffold", { savedMeshes: false });
  const diagnostics = result.diagnostics as { input?: { revit_version?: number } };
  assert.equal(diagnostics.input?.revit_version, 2025);
  assert.ok((result.model?.materials?.length ?? 0) > 100);
});
