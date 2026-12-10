/**
 * Measure the benchmark models against their Autodesk references and write
 * the baseline that `tests/rvt-benchmark-regression.test.ts` holds them to.
 *
 *   npm run rvt:benchmark-baseline -- "<UNBC BIM folder>" [rac,school,snowdon,unbc]
 *
 * The folder is the shared input folder: the four .rvt files with the
 * Autodesk GLB and SVF exports under `Autodesk Models/`
 * (see `BENCHMARK_MODELS`). Only rewrite the baseline after reviewing every
 * change it records.
 */

import { readFileSync, writeFileSync, existsSync } from "node:fs";

import { BENCHMARK_MODELS, measureBenchmarkModel, type BenchmarkModel } from "./lib/rvt-benchmark.ts";

const BASELINE = new URL("../tests/fixtures/rvt-benchmark-baseline.json", import.meta.url);
const [inputs, only] = process.argv.slice(2);
if (!inputs) {
  console.error('Usage: rvt-benchmark-baseline "<UNBC BIM folder>" [rac,school,snowdon,unbc]');
  process.exit(2);
}
const models = (only ? only.split(",") : Object.keys(BENCHMARK_MODELS)) as BenchmarkModel[];
const baseline = existsSync(BASELINE) ? JSON.parse(readFileSync(BASELINE, "utf8")) : { models: {} };
for (const model of models) {
  if (!(model in BENCHMARK_MODELS)) throw new Error(`unknown model ${model}`);
  const started = performance.now();
  const measured = measureBenchmarkModel(inputs, model);
  baseline.models[model] = { ...baseline.models[model], ...measured, knownOutliers: baseline.models[model]?.knownOutliers ?? {},
    knownManifestOutliers: baseline.models[model]?.knownManifestOutliers ?? {} };
  console.log(model, `${((performance.now() - started) / 1000).toFixed(0)} s`, {
    reference: measured.referenceVisibleIds,
    directMatches: measured.directMatches,
    within5cm: measured.within5cm,
    missing: Object.keys(measured.missing).length,
    missingInReportManifest: measured.missingInReportManifest.length,
    outsideTolerance: Object.keys(measured.outsideTolerance).length,
    manifestBoundsWithin5cm: `${measured.manifestBounds.within5cm} / ${measured.manifestBounds.compared}`,
  });
}
writeFileSync(BASELINE, `${JSON.stringify(baseline, null, 1)}\n`);
