# Independent retest of the December 9 RVT reader benchmark

Date: 2026-12-09. Reviter commit tested: `4a8fe6a` (the same commit the
benchmark recorded). This document re-runs the benchmark from
`rvt-benchmark-evidence.zip` (SHA-256
`246eaf2d070fdf5eb2654e7487a519a126ca4aab5e1c9eb4f5d5b45225ebe04f`) on a
separate Linux container, rebuilding every third-party tool from source at the
recorded commit, and checks each claim of the report. It was completed in a
second session after a container restart interrupted the first.

## Summary

Nearly every measured claim reproduces exactly: input hashes; Reviter, RvtIO,
rvt-rs and BIMCraft counts; RvtIO outputs byte for byte; rvt-rs ID matches and
5 cm bounds on all four models through two independent ID mappings; the UNBC
WASM GLB byte for byte; rvt-prt sheet inventories and drawing statistics; and
every BIMCraft count, refusal and diagnostic. Corrections and additions:

1. **rvt-rs WASM does not reject unknown option names** (the report says it
   does). `serde-wasm-bindgen` ignores keys it does not look up, so
   `deny_unknown_fields` has no effect; a misspelled limit is silently ignored.
2. **The UNBC wall 1734187 discrepancy is a build-target difference, not
   native vs WASM.** A glibc native build matches WASM; a musl build (the
   official CLI's target) reproduces the report's "native" vertices. It is the
   only UNBC element whose bounds differ between builds; neither build
   matches the reference.
3. **Reviter's own geometry is about as accurate as RvtIO's** on matched IDs
   (UNBC 99.3% within 5 cm against 99.6%). Its GLB writes feet, not metres,
   and drops per-element ownership. 10 UNBC stair IDs are missing from its
   element manifest even though their runs and landings are drawn.
4. rvt-rs's weakest result is Snowdon (974 / 1,310 within 5 cm): every miss is
   a Basic Wall whose length differs by 0.06–0.25 m.
5. RvtIO's duplicated UNBC GlobalIds are 2 values each shared by 4 entities.
6. rvt-prt mislabels a missing optional dependency (ezdxf) as "out of memory"
   when `--memory-limit` is set.
7. School and Snowdon, not tested in WASM by the report, also open and export
   there with the same counts as native.
8. **BIMCraft imports UNBC completely when given more time**: 25.8 minutes,
   1.27 GiB peak, GLB and IFC exported. The benchmark's 300 s stop was a time
   limit, not a memory or version failure.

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

**Fixed after the retest (2026-12-10).** The report's element manifest now
also lists every element that has no bounds of its own but owns drawn
elements in `Global/ElemTable`, when its own `ElementHeader` states a model
category (`reportElementManifest` in `lib/reviter/export-report.ts`). Such an
entry is `displayed: false`, with `geometry.source: "owned-elements"`, the
union of its parts' bounds, its UniqueId and `ownedElementIds`. Helpers that
are in the manifest but not drawn also list `ownedElementIds`. On UNBC the 10
absent stairs are now listed as `Stairs` with their runs, landings and
stringers (4–14 parts each). 121 owners qualify by ownership alone; the 111
whose header states no category, or says `Views`, are left out rather than
listed uncategorised. IFC and schedule exports are unchanged: they keep to
elements with bounds of their own.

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

**Fixed after the retest (2026-12-10).** `makeGlb` now writes a conforming glTF
by default: the root node scales feet to metres (positions stay the exact
Float32 local feet), each triangle keeps its Revit element through
`EXT_mesh_features` (`_FEATURE_ID_0` indexes the primitive's
`extras.revitElementIds`; vertices shared across elements are duplicated), and
a third defect found by the Khronos glTF validator is fixed: vertices with no
area-weighted normal had zero-length normals (25,127 errors on RAC before and
after the first two fixes; 0 now). The indoor project package scene, the
indoor worker and the source-inspection renderer read the feet layout, so they
request `layout: "legacy-revit-feet"`, which is byte-identical to the old
output (`tests/export-glb-units-ownership.test.ts` pins its SHA-256). From the
GLB file alone, with no manual scaling, RAC gives 441 matches / 407 within
5 cm and UNBC 36,400 / 36,159: the in-memory figures above. Both files pass the
glTF validator with 0 errors and 0 warnings.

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

## rvt-rs 0.29.0 (`4980cbef`) and rvt-prt 0.2.0 (`8f031c18`)

github.com release downloads are refused by this environment's proxy, so both
were built from source at the recorded commits (rustc 1.97.0, `--locked`; Node 22.23.5):
the native CLIs for `x86_64-unknown-linux-gnu`; `rvt-wasm` for
`wasm32-unknown-unknown` with `wasm-bindgen` 0.2.118 (`--target nodejs`, the
version in the lockfile); one extra `rvt-gltf` for
`x86_64-unknown-linux-musl`, the target of the official CLI the report used;
and the rvt-prt wheel with maturin (it pins `rvt = 0.28.0` from crates.io, as
the report states). The benchmark's own commands and limits were used.

### rvt-rs native

| Model | Decoded records | Exported / with geometry / box bodies | IFC time, peak RSS | GLB bytes (= benchmark) |
|---|---:|---:|---:|---:|
| rac | 642 | 467 / 455 / 14 | 7.6 s, 310 MiB | 26,576,256 |
| school | 5,819 | 5,631 / 5,597 / 30 | 11.0 s, 415 MiB | 58,241,440 |
| snowdon | 6,367 | 6,180 / 6,102 / 141 | 47.4 s, 1,257 MiB | 245,342,408 |
| unbc | 38,179 | 38,091 / 36,174 / 144 | 62.6 s, 1,542 MiB | 70,915,044 |

`rvt-ifc` diagnostics are line-for-line the benchmark's apart from a few
written-byte counts (School identical). UNBC reproduces every stated figure:
13 storeys, 1,917 elements carried by their parts, 28,141 of 28,181 box bodies
replaced from saved graphics (842,759 triangles), 527 Revit properties on 293
elements and 38 types with 38 named parameters left out, a 227.5 MB IFC. Times
are lower than the report's on this machine; they are single observations.

### Identity and bounds (rvt-rs)

| Model | Direct ID matches | Within 5 cm | Report | Verdict |
|---|---:|---:|---|---|
| rac | 425 / 444 | 388 | 425 / 388 | confirmed |
| school | 5,470 / 5,473 | 5,416 | 5,470 / 5,416 | confirmed |
| snowdon | 1,310 / 1,310 | 974 | 1,310 / 974 | confirmed |
| unbc | 36,124 / 36,422 | 35,237 | 36,124 / 35,237 | confirmed |

These were obtained twice: from the native GLB through the benchmark's
`map_glb_source_ids.py` (IFC Name + type → Tag; every drawable node mapped,
same counts as the benchmark), and independently from the WASM GLB through the
model's entity table (`extras.entityIndex` → `BuildingElement.type_guid`). Both
give the same numbers on every model. UNBC's 298 misses are the same set the
report describes.

Snowdon's 974 / 1,310 (74%) is the weakest bounds result of the readers
(RvtIO 1,301). All 336 misses are Basic Walls (partitions, chase walls,
rainscreen exterior walls) whose height and thickness agree but whose length
differs by 0.06–0.25 m (median 0.13 m): consistent with wall-end join
trimming, though the cause was not traced.

### rvt-rs WebAssembly

| Model | Open (geometry) | Scene + GLB | Counts vs native | GLB |
|---|---:|---:|---|---|
| rac | 13.0 s | 1.9 s | same | geometry buffer byte-identical to native |
| school | 17.5 s | 5.6 s | same | geometry buffer byte-identical to native |
| snowdon | 76.2 s | 14.3 s | same | 9 position arrays differ, no element bounds change |
| unbc | 83.8 s | 11.2 s | same | **byte-identical to the benchmark's official WASM GLB** (`1f77926a…`) |

The report tested only RAC and UNBC; School and Snowdon also open in WASM.
Process peaks were 0.72 / 1.01 / 3.33 / 2.09 GiB (UNBC: report 2.10 GiB). The
harness opened each model twice (see the next point), so whole-process times
are not comparable with the report's.

- **API change: confirmed.** `openRvtBytesWithDiagnosticsModeAndLimits` is
  absent; `openRvtBytesWithDiagnosticsModeAndOpenLimits(bytes, mode, limits,
  progress?)` is present.
- **"Unknown fields throw": not confirmed.** `LimitsOptions` is declared
  `deny_unknown_fields`, but `serde-wasm-bindgen` 0.6.5 deserialises a struct
  by reading only the declared keys from the JS object, so extra keys are never
  seen. `{ bogusOption: 1 }` opened every model normally. A misspelled option
  (`maxInflatebytes`) is silently ignored and the default applies. The claim
  appears only in the report text, not in any executed check. An adapter must
  validate option names itself.
- **Source identity via `type_guid`: confirmed** (every drawable node mapped;
  counts above).

### UNBC wall 1734187: a build-target difference, not native vs WASM

| Build | Extent X / Y / Z (m) | Max error vs reference |
|---|---|---:|
| Autodesk reference | 2.022529 / 1.2 / 2.022528 | — |
| native, `linux-gnu` (this retest) | 1.422528 / 1.2 / 1.422528 | 0.600 m |
| native, `linux-musl` (this retest) | 1.510396 / 1.2 / 1.934660 | 0.512 m |
| WASM (this retest = official) | 1.422528 / 1.2 / 1.422528 | 0.600 m |

The musl build reproduces the report's "native" vertices exactly; the glibc
build reproduces its WASM ones. The glibc output was identical over three runs,
including at 4 threads. Across all of UNBC this is the **only** element whose
bounds differ between the musl and glibc builds; glibc and WASM agree on every
element's bounds (208 position arrays differ, 196 of them only in vertex
order). So the report's finding is real, but it is a dependency on the
compilation target (most likely floating-point library behaviour, not
established), not a WASM defect. Neither result matches the reference.
Evidence: `rvt-rs/results/unbc-wall-1734187-build-targets.json`.

### rvt-prt

| Claim | Retest | Verdict |
|---|---|---|
| Sheets discovered: 6 / 2 / 55 / 0 | 6 / 2 / 55 / 0 | confirmed |
| RAC A102 PDF, DWFx, two plan DXFs | produced (9.1 s, 0.91 GiB for the PDF) | confirmed |
| School A1 PDF, DWFx, one plan DXF | produced (9.4 s, 1.04 GiB) | confirmed |
| PDF vector paths 648 / 1,854 | 648 / 1,854; same text counts and page sizes | confirmed |
| DXFs reopen with 0 audit errors / fixes; DWFx parses | same entity counts, 0 / 0, same DWFx element counts | confirmed |

The rendered pages (`rvt-prt/results/<model>/sample-sheet-preview.png`) show
walls, doors, grids, room names and numbers, viewport titles and title blocks;
there are no dimensions. RAC A102 also shows a stray `?` marker under the
Level 1 viewport and overlapping Linen/Bath room labels on Level 2. No
Revit-produced PDF exists for these sheets, so no accuracy is claimed.

**New, minor:** DXF output needs the optional `rvt-prt[dxf]` extra (ezdxf).
Without it, and with `--memory-limit` set, rvt-prt reports
`out of memory within --memory-limit 4 GB (loading ezdxf)`: `cli.py` reports
every `ImportError` as an out-of-memory error. With ezdxf 1.4.5 (the
benchmark's version) both DXF prints succeeded.

Not retested: rvt-rs parameter JSONL counts, `rvt-schedule` CSVs, the native
SVG plans and the IfcOpenShell tessellation samples.

## BIMCraft (`IPedrax/BIMCraft` at `f76d1858`)

Built from source (`cargo build --release --locked -p bimcraft-cli`, 16 min
with no other jobs running; the earlier SIGKILL was memory pressure from
parallel builds). The benchmark used the CI artifact of the same commit. The
benchmark's `run_benchmark.py` was rerun unchanged except for paths (now taken
from `BIMCRAFT_ROOT` / `BIMCRAFT_CLI`), with its limits: 300 s, 3,072 MiB
address space, 2 threads.

| Model | Native inventory (total / placed / rooms) | Imported incl. levels | Rooms | GLB | IFC | Import time | Same as benchmark |
|---|---:|---:|---:|---|---|---:|---|
| rac | 1,220 / 893 / 14 | 482 | 11 | 456 meshes, 236,262 triangles | 7,866,107 bytes | 3.9 s | yes |
| school | 8,990 / 7,693 / 91 | 5,580 | 53 | 5,486 meshes, 640,741 triangles | 22,645,571 bytes | 11.9 s | yes |
| snowdon | 16,059 / 14,531 / 54 | 7,496 | 22 | refused: 3,285,860 > 1,600,000 triangles | 111,156,790 bytes, from saved BIMC (60.8 s, 1.83 GiB) | 86.7 s | yes (IFC 13 bytes longer, identical entity counts by type) |
| unbc | 51,654 / 49,689 / 0 | not reached | — | — | — | killed at 300 s, 751 MiB | yes |

Importer message counts (67 / 63 / 134) and IFC entity counts by type are
identical to the benchmark on all three completed models; BIMC sizes differ by
a few bytes. Original RVT hashes were unchanged after every run.

| Claim | Retest | Verdict |
|---|---|---|
| Rooms 14→11, 91→53, 54→22, attributed to imported walls not enclosing the room box (no curtain walls / room separation lines) | same counts and messages | confirmed |
| RAC: 10 openings narrowed, 2 skylights left out | same message, same IDs | confirmed |
| Snowdon GLB refused at the hard-coded triangle cap; no CLI override | `MAX_TRIS = 1_600_000` in `crates/core/src/gltf.rs`; same refusal | confirmed |
| Snowdon IFC can be exported separately from the saved BIMC | `bimcraft-cli convert` succeeded | confirmed |
| UNBC import not finished within 300 s (not proof the version is unsupported) | killed at 300.06 s; inventory (`info`) succeeded in 2.3 s | confirmed |
| CLI exports newly allocated BIMCraft IDs, not Revit IDs | GLB node names are BIMCraft IDs (`100006`…); 0 native IDs in RAC's GLB/IFC and Snowdon's IFC (School: 6 and 1 coincidental numeric matches) | confirmed |
| Library exposes an origins map the CLI discards | `bimcraft_rvt::import_path_with_origins` exists (`crates/rvt/src/import.rs:241`); the CLI calls `import_path` (`apps/bimcraft-cli/src/revit.rs:39`) | confirmed |

**New: UNBC completes with a longer limit.** Rerun with 1,800 s and 8 GiB
(still 2 threads), the import, BIMC save, GLB and IFC exports all succeeded in
1,549 s (25.8 min; 1,532 s of user CPU, so essentially single-threaded) at a
peak of 1.27 GiB, well under the benchmark's 3 GiB cap: only the time budget
stopped it before. Result: 37,801 imported objects including 13 levels (26,222
components, 9,347 walls, 1,754 doors, 311 columns, 74 floors, 48 ceilings, 20
roofs, 12 windows); GLB 35,970 meshes and 1,084,791 triangles (under the cap);
IFC 81.9 MB. Its 126 importer messages include 18,062 mullions and 6,231
curtain panels imported from their type shape without connectors, 7,514 walls
kept as their saved graphics until edited, 1,818 curtain/storefront walls
drawing nothing of their own, and several thousand zero-volume elements left
out (`bimcraft/results/unbc-long/import-summary.json`). These are counts of
BIMCraft objects, not a fidelity measure; no geometry comparison was run.

Not retested: the IfcOpenShell audit of Snowdon's IFC (7,447 physical
elements, no duplicate GlobalIds) and the GLB numeric validation.

## Regression test

`tests/rvt-benchmark-regression.test.ts` repeats the Reviter measurement
above from the inputs, with the reference extraction ported to TypeScript
(`scripts/lib/rvt-benchmark.ts`). It holds each model to
`tests/fixtures/rvt-benchmark-baseline.json`, which reproduces every figure
above (441 / 407, 5,473 / 5,446, 1,310 / 1,293, 36,400 / 36,159). It checks:
- no fewer elements drawn or within 5 cm;
- no newly undrawn or newly out-of-tolerance element;
- no known outlier more than 5 cm worse;
- every undrawn reference element listed in the report manifest.

The 5 cm checks run twice: on the drawn triangles, and on the bounds the
report's manifest records. The named outliers are pinned where they occur.
RAC topography 490318 and 411452 and structural foundation 766598 are off in
the drawn geometry. School roof 140056, UNBC floor 502039 and stairs supports
1523160–1523162 are off only in the manifest bounds: their drawn triangles are
within 5 cm. Improvements are reported as test diagnostics. Run it with the
shared input folder:

```bash
RVT_BENCHMARK_INPUTS="/path/to/UNBC BIM" NODE_OPTIONS=--max-old-space-size=6144 node --experimental-strip-types --import ./scripts/register-test-typescript.mjs --test tests/rvt-benchmark-regression.test.ts
```

After reviewing a change, `npm run rvt:benchmark-baseline -- "/path/to/UNBC BIM"`
rewrites the baseline.

## Reproduction

Scripts and trimmed results are in `docs/rvt-benchmark-retest/`:

- `reviter/reference_ids.py`: reference IDs and manifest-bounds comparison.
- `reviter/glb_units.mjs`: per-triangle bounds and the unit test.
- `reviter/stair_regroup.py`: attribution of the unmatched stairs.
- `reviter/results/<model>/`: summary metrics, comparison and unit results.
- `rvtio/`: harness (`RVTIO_RETEST_ROOT` names its workspace) and comparisons.
- `rvt-rs/run_native.sh BIN_DIR IN_DIR OUT_DIR MODEL`: benchmark CLI arguments;
  `wasm_run.mjs PKG_DIR INPUT OUT_DIR`: WASM run; `glb_elements.py` and
  `compare_ids.py`: element bounds and ID/bounds comparison;
  `idmap_from_mapper.py`: native mapping from the benchmark's
  `map_glb_source_ids.py`; `glb_diff.py`: accessor-level GLB difference.
  Results: `rvt-rs/results/{native,wasm}/<model>/` and
  `rvt-rs/results/unbc-wall-1734187-build-targets.json`.
- `rvt-prt/run.sh PRT_BIN IN_DIR OUT_DIR`: sheet inventory and sample prints;
  results with drawing validation and previews in `rvt-prt/results/`.
- `bimcraft/run_benchmark.py` (set `BIMCRAFT_ROOT`, `BIMCRAFT_CLI`),
  `finish_exports.py`, `check_outputs.py`, `compare_to_benchmark.py`; results
  in `bimcraft/results/`.

Inputs are the 13 files of the shared Drive folder, checked against the
evidence bundle's `inputs/manifest.json` (short names such as `rac.rvt` are
the manifest's). Model outputs (GLB, IFC, BIMC, PDF) are not committed: they
are reproducible from the scripts and too large for the repository.
