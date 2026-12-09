# Independent retest of the December 9 RVT reader benchmark

Date: 2026-12-09. Reviter commit tested: `4a8fe6a` (the same commit the
benchmark recorded). This document re-runs the benchmark from
`rvt-benchmark-evidence.zip` (SHA-256
`246eaf2d070fdf5eb2654e7487a519a126ca4aab5e1c9eb4f5d5b45225ebe04f`) on a
separate Linux container, rebuilding every third-party tool from source at the
recorded commit, and checks each claim of the report.

## Inputs

All 13 benchmark inputs downloaded from the shared Drive folder matched the
SHA-256 values in the evidence bundle's `inputs/manifest.json` (four RVTs, the
UNBC IFC, four Autodesk GLBs and four SVF property packages). Every tool left
the original RVT bytes unchanged.

| Key | Source file | Revit release |
|---|---|---:|
| rac | RAC Basic Sample Project | 2025 |
| school | Technical School (current m) | 2025 |
| snowdon | Snowdon Towers Sample Architectural | 2024 |
| unbc | UNBC Model 2026-06-30 FINAL (Fixed Library) | 2027 |

## Method

Reference identity is recomputed independently of the benchmark scripts: each
Autodesk GLB node's `extras.autodeskDbId` is mapped through the paired SVF
property database (`objects_*.json.gz`) to the Revit `ElementId`; an ID is
"visible" when at least one triangle is drawn for it. Reviter's displayed IDs
come from `elementManifest.elements[].displayed` (source IDs present in the
mesh `elementIds` before GLB batching). Bounds agreement means all three
extents within 5 cm of the reference.

## Reviter (commit `4a8fe6a`)

Run with the benchmark's own `run_reviter.mjs` (paths re-pointed to this
checkout), Node 22, same conversion and IFC options.

| Model | State | Time | Peak RSS | IFC products / represented | Triangles | Same as benchmark |
|---|---|---:|---:|---:|---:|---|
| rac | converted | 65 s | 1,056 MiB | 578 / 472 | 207,430 | yes |
| school | converted | 85 s | 1,257 MiB | 5,758 / 5,598 | 431,536 | yes |
| snowdon | converted | 323 s | 3,446 MiB | 9,831 / 9,006 | 1,760,534 | yes |
| unbc | converted | 135 s | 2,613 MiB | 40,259 / 36,434 | 898,257 | yes |

Times are single observations on a 4-CPU machine shared with other builds.
Enrichment preserved the geometry hash on all four. On UNBC the bundled
`helenkwok/rvt-rs` 0.4.0 reader reported `unsupported-version` (Revit 2027
outside its verified 2016–2026 range), as the report stated.

### Identity against the Autodesk references

| Model | Reference visible IDs | Reviter displayed | Direct matches | Report | Verdict |
|---|---:|---:|---:|---:|---|
| rac | 444 | 458 | 441 | 441 | confirmed |
| school | 5,473 | 5,513 | 5,473 | 5,473 | confirmed |
| snowdon | 1,310 | 8,959 | 1,310 | 1,310 | confirmed |
| unbc | 36,422 | 36,434 | 36,400 | 36,400 | confirmed |

Every unmatched ID is a `Stairs` container. RAC's 3 are `not-rendered-helper`
stairs whose 3 Runs and 1 Landing are drawn. On UNBC, after aligning frames
by the median offset of 7,900 matched walls/floors/columns (zero deviation),
all 22 unmatched stair IDs have Reviter-drawn Runs / Stringer Carriages
(usually Landings too) inside their reference box: the geometry is present and
attributed to child elements. 12 of the 22 are in Reviter's manifest as
helpers; **10 are absent from the element manifest entirely** — an identity
gap, not a geometry gap.

### Bounds accuracy (new; the report could not measure this for Reviter)

The report compared bounds only for RvtIO and rvt-rs because Reviter's GLB
carries no element ownership. Measured from Reviter's own per-triangle
`elementIds` and the exact Float32 positions that `makeGlb` writes:

| Model | Reviter within 5 cm | RvtIO within 5 cm (report, reproduced) |
|---|---:|---:|
| rac | 407 / 441 (92.3%) | 416 / 431 (96.5%) |
| school | 5,446 / 5,473 (99.5%) | 5,463 / 5,473 (99.8%) |
| snowdon | 1,293 / 1,310 (98.7%) | 1,301 / 1,310 (99.3%) |
| unbc | 36,159 / 36,400 (99.3%) | 35,981 / 36,124 (99.6%) |

Reviter's in-memory geometry is broadly on par with RvtIO and matches more IDs.
Largest outliers worth a look: School roof 140056, RAC topography and
structural foundations, UNBC floor 502039 and stair supports (from manifest
bounds; see `docs/rvt-benchmark-retest/reviter/`).

### GLB export defects (both confirmed)

1. **Units.** `lib/reviter/export-glb.ts` writes local Revit feet; the root node
   only rotates Z-up to Y-up and records `extras.originFeet`. On every model 0
   elements match the reference with the GLB taken as metres, while the
   figures above match after × 0.3048. glTF consumers will show the model
   3.28× too large.
2. **Ownership.** Every `MeshData` batch carries `elementIds` (one Revit ID per
   triangle; 94 / 49 / 148 / 31 batches for rac / school / snowdon / unbc), but
   `makeGlb` emits only the batch name, a material ID and normals. The GLB
   cannot be mapped back to Revit elements.

`tests/export-glb-native-material.test.ts` and `tests/export-ifc.test.ts`
pass (11 tests) but neither asserts units or per-element ownership.

## RvtIO v0.8.0 (`01b3a9e7`, built from source, .NET 10 SDK)

Every claim reproduced; `model.glb`, `model.ifc` and `elements.csv` are
byte-identical to the benchmark's outputs on all four models.

| Claim | Report | Retest | Verdict |
|---|---|---|---|
| Element-table rows decoded | all (UNBC 74,438) | all; RAC 8,327, School 17,524, Snowdon 47,233, UNBC 74,438 | confirmed |
| Snowdon needs more memory | retry succeeded | 4 GiB heap: out of memory at 106 s; 6 GiB: success, 259 s, 6.10 GiB peak | confirmed |
| Duplicate IFC GlobalIds | Snowdon 6, UNBC 2 | same; type objects and `IfcRelDefinesByType` | confirmed, but UNBC's 2 values are each shared by 4 entities |
| Direct ID matches | 431 / 5,473 / 1,310 / 36,124 | same | confirmed |
| Within 5 cm | 416 / 5,463 / 1,301 / 35,981 | same (UNBC 35,908 within 1 cm) | confirmed |
| RAC A102 stock print blank | title block only | 840×594 mm, title block and logo, empty drawing region | confirmed |
| UNBC unmatched IDs | 298 | 215 Top Rails, 82 Stairs, 1 Part | confirmed |

RvtIO's IFC is IFC2X3. Not re-tested: the regrouping follow-up for Top Rails /
stairs and the write-check stages.

## rvt-rs 0.29.0 and rvt-prt 0.2.0 — paused, partial

Cloned `DrunkOnJava/rvt-rs` at `4980cbef` and `puzzbobb/rvt-prt` at
`8f031c18`; github.com release downloads are refused by this environment's
proxy, so everything is built from source (git clone and crates.io work).

- Native CLIs (`rvt-info`, `rvt-ifc`, `rvt-gltf`, `rvt-elements`,
  `rvt-sheet`, `rvt-schedule`) built successfully.
- Native IFC + GLB done for rac, school and snowdon (observations in
  `docs/rvt-benchmark-retest/rvt-rs/results/native/`; IFC building elements
  with geometry: 455, 5,597 and 6,102). **unbc not yet run.**
- WASM build and rvt-prt (maturin) build were mid-compile when the container
  restarted. Not yet tested: WASM open/GLB on rac and unbc (report: UNBC
  ≈137 s, 2.10 GiB), the WASM API change, the 425 / 5,470 / 1,310 / 36,124 ID
  matches, UNBC 35,237 within 5 cm, wall 1734187, and rvt-prt sheet listing
  and RAC A102 / School A1 prints.

## BIMCraft (`f76d1858`) — paused, not built

The first `cargo build --release` was killed with SIGKILL while compiling
`bimcraft-core` (memory pressure from parallel builds on a 15 GB machine);
the second build was interrupted by a container restart. No BIMCraft claim has
been retested yet. Rebuild with `-j1` or after other jobs finish.

## Resuming

Inputs: download the shared Drive folder again (or reuse a copy) and check
the hashes against the evidence bundle's `inputs/manifest.json`. The evidence
bundle is `rvt-benchmark-evidence.zip` on Drive. Remaining work, in order:

1. rvt-rs: native unbc; build `rvt-wasm` for `wasm32-unknown-unknown` and run
   rac/unbc in Node; run `docs/rvt-benchmark-retest/rvt-rs/compare_ids.py`
   against the Autodesk references.
2. rvt-prt: build the wheel with maturin; `list` all four models; print RAC
   A102 and School A1; render and inspect the PDFs.
3. BIMCraft: build `bimcraft-cli` at `-j1`; rerun the four models with the
   benchmark's limits (300 s, 3,072 MiB, 2 threads) and one longer UNBC run.
4. Replace the two "paused" sections above with claim-by-claim verdicts.

## Reproduction

Scripts and trimmed results are in `docs/rvt-benchmark-retest/`:

- `reviter/reference_ids.py`: reference IDs and manifest-bounds comparison.
- `reviter/glb_units.mjs`: per-triangle bounds and the unit test.
- `reviter/stair_regroup.py`: attribution of the unmatched stairs.
- `reviter/results/<model>/`: summary metrics, comparison and unit results.
- `rvtio/`, `rvt-rs/`, `bimcraft/`: the harness and comparison scripts each tool's retest used. These were written in a scratch workspace, so adjust the paths before rerunning them.
