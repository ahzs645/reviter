/**
 * The December 2026 reader benchmark as a regression test.
 *
 * Set `RVT_BENCHMARK_INPUTS` to the shared "UNBC BIM" input folder (the four
 * .rvt files and their Autodesk GLB and SVF exports) to run it, and
 * optionally `RVT_BENCHMARK_MODELS=rac,school` to run fewer models. UNBC needs
 * about 3 GiB of heap: `NODE_OPTIONS=--max-old-space-size=6144`.
 *
 * Every model is held to `tests/fixtures/rvt-benchmark-baseline.json`:
 * - no fewer reference elements drawn, and no fewer within 5 cm;
 * - no reference element newly undrawn, and every undrawn one still listed in
 *   the report's element manifest (the stair containers);
 * - no element newly outside 5 cm, and no known outlier more than 5 cm worse,
 *   both for the drawn triangles and for the bounds the report's manifest
 *   records (where the named outliers such as School roof 140056 and UNBC
 *   floor 502039 are).
 * An improvement is reported, not failed: review it, then rewrite the baseline
 * with `npm run rvt:benchmark-baseline`.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { BENCHMARK_MODELS, measureBenchmarkModel, type BenchmarkMeasurement, type BenchmarkModel } from "../scripts/lib/rvt-benchmark.ts";

type Baseline = BenchmarkMeasurement & {
  /** Drawn-geometry outliers worth naming, with a note. */
  knownOutliers: Record<string, string>;
  /** Manifest-bounds outliers worth naming, with a note. */
  knownManifestOutliers: Record<string, string>;
};

/** Ids outside tolerance now that were not in the baseline, or more than 5 cm worse than it. */
function regressions(measured: Record<string, number>, expected: Record<string, number>) {
  return {
    added: Object.entries(measured).filter(([id]) => !(id in expected)).map(([id, mm]) => `${id}: ${mm} mm`),
    worse: Object.entries(measured)
      .filter(([id, mm]) => id in expected && mm > expected[id]! + 50)
      .map(([id, mm]) => `${id}: ${expected[id]} → ${mm} mm`),
    fixed: Object.keys(expected).filter((id) => !(id in measured)),
  };
}

const millimetres = (outliers: BenchmarkMeasurement["outsideTolerance"]) =>
  Object.fromEntries(Object.entries(outliers).map(([id, value]) => [id, value.mm]));

const baseline = JSON.parse(
  readFileSync(new URL("./fixtures/rvt-benchmark-baseline.json", import.meta.url), "utf8"),
) as { models: Record<BenchmarkModel, Baseline> };
const inputs = process.env.RVT_BENCHMARK_INPUTS;
const selected = new Set((process.env.RVT_BENCHMARK_MODELS ?? Object.keys(BENCHMARK_MODELS).join(",")).split(","));

test("the baseline names its known outliers among the elements outside 5 cm", () => {
  for (const [model, expected] of Object.entries(baseline.models)) {
    assert.equal(expected.directMatches, expected.referenceVisibleIds - Object.keys(expected.missing).length, model);
    assert.equal(expected.within5cm, expected.directMatches - Object.keys(expected.outsideTolerance).length, model);
    assert.equal(
      expected.manifestBounds.within5cm,
      expected.manifestBounds.compared - Object.keys(expected.manifestBounds.outsideTolerance).length,
      model,
    );
    for (const id of Object.keys(expected.knownOutliers)) assert.ok(id in expected.outsideTolerance, `${model} ${id}`);
    for (const id of Object.keys(expected.knownManifestOutliers)) {
      assert.ok(id in expected.manifestBounds.outsideTolerance, `${model} manifest ${id}`);
    }
  }
});

for (const model of Object.keys(BENCHMARK_MODELS) as BenchmarkModel[]) {
  const expected = baseline.models[model];
  test(`${model} matches the Autodesk reference no worse than the baseline`, {
    skip: !inputs ? "RVT_BENCHMARK_INPUTS is not set" : !selected.has(model) ? "not selected" : !expected ? "no baseline" : false,
  }, (t) => {
    const measured = measureBenchmarkModel(inputs!, model);
    assert.equal(measured.sourceSha256, expected!.sourceSha256, "the input model is not the one the baseline measured");
    assert.equal(measured.referenceVisibleIds, expected!.referenceVisibleIds, "the Autodesk reference is not the one the baseline measured");

    const newlyMissing = Object.keys(measured.missing).filter((id) => !(id in expected!.missing));
    assert.deepEqual(newlyMissing, [], "reference elements Reviter no longer draws");
    assert.deepEqual(
      Object.keys(measured.missing).filter((id) => !measured.missingInReportManifest.includes(id)),
      [],
      "undrawn reference elements missing from the report's element manifest",
    );
    assert.ok(measured.directMatches >= expected!.directMatches, `${measured.directMatches} drawn, baseline ${expected!.directMatches}`);

    const drawn = regressions(millimetres(measured.outsideTolerance), millimetres(expected!.outsideTolerance));
    assert.deepEqual(drawn.added, [], "drawn elements newly outside 5 cm of the reference");
    assert.deepEqual(drawn.worse, [], "drawn outliers more than 5 cm worse");
    assert.ok(measured.within5cm >= expected!.within5cm, `${measured.within5cm} within 5 cm, baseline ${expected!.within5cm}`);

    const recorded = regressions(measured.manifestBounds.outsideTolerance, expected!.manifestBounds.outsideTolerance);
    assert.deepEqual(recorded.added, [], "manifest bounds newly outside 5 cm of the reference");
    assert.deepEqual(recorded.worse, [], "manifest-bounds outliers more than 5 cm worse");
    assert.ok(
      measured.manifestBounds.within5cm >= expected!.manifestBounds.within5cm,
      `${measured.manifestBounds.within5cm} manifest bounds within 5 cm, baseline ${expected!.manifestBounds.within5cm}`,
    );

    const nowDrawn = Object.keys(expected!.missing).filter((id) => !(id in measured.missing));
    if (drawn.fixed.length || recorded.fixed.length || nowDrawn.length) {
      t.diagnostic(
        `improved: drawn within 5 cm ${drawn.fixed.join(", ") || "none"}; manifest bounds within 5 cm ` +
          `${recorded.fixed.join(", ") || "none"}; now drawn ${nowDrawn.join(", ") || "none"}`,
      );
    }
    for (const [id, note] of Object.entries(expected!.knownOutliers)) {
      t.diagnostic(`${id} (${note}): drawn ${measured.outsideTolerance[id]?.mm ?? "within 5 cm"} mm`);
    }
    for (const [id, note] of Object.entries(expected!.knownManifestOutliers)) {
      t.diagnostic(`${id} (${note}): manifest ${measured.manifestBounds.outsideTolerance[id] ?? "within 5 cm"} mm`);
    }
  });
}
