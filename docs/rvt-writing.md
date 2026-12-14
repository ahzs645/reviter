# Writing RVT files

Reviter can write parameter values back into a Revit project (`.rvt`) or
family (`.rfa`) without Revit. The code is in `lib/reviter/rvt-write/`. The
writer in `lib/reviter/rvt-write/rvtio/` is a near line-by-line TypeScript port
of [RvtIO](https://github.com/IOExtend/RvtIO)'s write path at commit `01b3a9e`
(MIT; see `THIRD-PARTY-NOTICES.md`). It writes what RvtIO writes, with RvtIO's
checks, refusal codes and messages, and was compared with RvtIO's own output
edit by edit (see "Checked against RvtIO" below).

**Opening an edited file in Revit is the final check, and it has not been done
yet.** Until it has, treat edited files as candidates, and keep the source.

## What can be written

One command reads or writes parameters, after RvtIO's `set-parameter`,
`set-family-parameter` and `edit-parameters`:

```
npm run rvt:set-parameter -- <source.rvt> <output.rvt> <elementId> <PARAMETER> "<value>"
npm run rvt:set-parameter -- <source.rvt> <output.rvt> <elementId> <PARAMETER> --clear
npm run rvt:set-parameter -- <source.rfa> <output.rfa> "<type name>" <PARAMETER> "<value>"
npm run rvt:set-parameter -- <source.rvt|.rfa> <output> --edits <edits.json>
npm run rvt:set-parameter -- <source.rvt> <elementId> <PARAMETER>        # read
```

`PARAMETER` is a built-in name or id, or the positive element id of a
project, shared or global parameter definition. An edits file is RvtIO's: a
JSON array of `{ "elementId", "parameterId", "value" }` (`"typeName"` in a
family), with `null` to clear. Every edit of a batch must succeed or nothing
is written. Numbers take units as Revit shows them (`"3000 mm"`, `"12 ft"`), parsed and formatted as .NET does.

| PARAMETER | Written on | Port of |
| --- | --- | --- |
| `ALL_MODEL_MARK`, `ALL_MODEL_INSTANCE_COMMENTS` | straight walls; family instances (Comments: door, window, furniture and generic-model instances) | `ParameterWriter` |
| `ALL_MODEL_TYPE_MARK`, `ALL_MODEL_TYPE_COMMENTS`, `ALL_MODEL_DESCRIPTION`, `ALL_MODEL_MANUFACTURER`, `ALL_MODEL_MODEL`, `ALL_MODEL_URL`, `FIRE_RATING`, `ALL_MODEL_COST` | wall types and family types (Fire Rating: wall and door types) | `ParameterWriter`, `LoadedFamilyParameterWriter` |
| `ALL_MODEL_IMAGE`, `ALL_MODEL_TYPE_IMAGE` | walls, rooms, door, window, furniture and generic-model instances; wall types. The value is the id of an image (imported or linked) or of a level, or -1 | `ImportedImageReference`, `LinkedImageReference` |
| `PROJECT_NAME`, `PROJECT_NUMBER`, `PROJECT_ADDRESS`, `CLIENT_NAME`, `PROJECT_STATUS`, `PROJECT_ISSUE_DATE` | Project Information (element id 0 or its id) | `ParameterWriter` |
| `DATUM_TEXT` | the name of a level, grid or multi-segment grid | `DatumNameWriter` |
| `LEVEL_ELEV` | a level, moving the walls, openings and plan views that depend on it | `LevelElevationWriter`, `WallHeightWriter` |
| `WALL_USER_HEIGHT_PARAM`, `WALL_BASE_OFFSET`, `WALL_TOP_OFFSET`, `WALL_BASE_CONSTRAINT`, `WALL_HEIGHT_TYPE` | straight walls and the rectangular openings they host, with joins, room bounding and opening warnings | `WallHeightWriter`, `WallOpening*`, `WallGeometryArchive` |
| a project or shared parameter id | text, integer, Yes/No, number with units, currency, material and family-type values bound to the element's category; clearing a shared parameter that hides when empty | `UserParameterWriter`, `ParameterMeasurement`, `ProjectFamilyReference` |
| a parameter declared inside a loaded family | the family's own value on a loaded family instance or type, with its formulas re-evaluated | `LoadedFamilyParameterWriter`, `FamilyFormulaPropagation`, `ParameterFormulaEvaluator` |
| a global parameter id, as both ids | the global's value and every element value it drives | `GlobalParameterWriter` |
| in an `.rfa`: a family parameter or supported built-in, by type name | the family type's value, with formulas and the `PartAtom` XML | `StandaloneFamilyParameterWriter` |

Each owner, category and storage restriction is RvtIO's: it is what RvtIO
verified against Revit, and anything outside it is refused. The older
`npm run rvt:project-info` and `npm run rvt:element-text` commands, and the
reading mode of `rvt:set-parameter`, still use Reviter's earlier writers and
readers (`element-text.ts`, `user-parameter.ts`, `datum-name.ts`,
`project-info.ts`); on every edit compared, they give the same bytes as the
port.

Every command:
- Never changes the source.
- Never replaces an existing file: it writes a temporary file and links it into
  place.
- Refuses an output in another folder unless you pass `--allow-relocation`,
  because a move changes where relative links resolve; linked images are
  checked as RvtIO checks them.
- Exits with code 3 and RvtIO's refusal code (`error [code]: message`) when the
  file or edit is outside what has been verified, and writes nothing when the
  value already matches.

## How a write works

1. **Container** (`cfb-patch.ts`). The compound file is patched in place,
   following the MS-CFB specification; OpenMcdf code is not used.
   - Every stream that is not replaced keeps its bytes and its sector offsets.
   - The header, directory tree, CLSIDs, state bits and timestamps also keep
     their bytes.
   - Only the replaced streams' sectors, the allocation tables and their two
     directory entries change.
   - Freed sectors are zeroed, so an old value does not survive in free space.
   - The result is read back and every stream is compared before it is
     returned.
2. **Pages** (`page-codec.ts`, ported from RvtIO). Paged streams carry 353
   Hamming check bytes per 64,896-byte page, plus a coded last page.
3. **Partition records** (`partition-stream.ts`, following RvtIO).
   - The stream is walked with every gzip CRC, record length, Adler-32
     (channels 102 and 103) and per-block owner census checked.
   - Untouched blocks and chains are copied byte for byte.
   - An edited chain is rebuilt in segments of at most 128 KiB.
   - The edited block's `SignatureMarker` is emptied, because Revit no longer
     signs its bytes.
   - The output is walked again, and must hold the same records in the same
     order with only the edited bodies changed.
4. **Project Information**. The field is stored twice, in the `ProjectInfo`
   element record and in the `.project.xml` inside the `ProjectInformation`
   ZIP, and both are changed together. Only the XML text changes; the ZIP
   entry's name, time, date and flags are kept, where RvtIO writes .NET's
   (the XML inside is identical).
5. **Record walk** (`rvtio/wide-block-walker.ts`, a port of RvtIO's
   `WideBlockWalker` with its extensible-storage entity schemas). An element
   record is read field by field from the class schema in `Formats/Latest`:
   the class chain's stored fields, base class first, then every object an
   owned pointer queued, in queue order. A walk counts only when it ends
   exactly at the end of the body.
6. **Planning** (`rvtio/parameter-writer.ts` and the writers it calls). Each
   edit is planned against the source plus the edits already planned in its
   batch, as RvtIO does. The checks are RvtIO's, among them:
   - the element is in `Global/ElemTable` and has exactly one header and one
     body record in the project's own block, in no design option and no
     group, and its body walks exactly;
   - the owner class, category and parameter storage are ones RvtIO verified;
   - global-parameter associations: a parameter a global drives is
     `read-only-parameter`, except through the global itself;
   - on a loaded family: the family checks of `LoadedFamilyParameterWriter`
     (top-level instance, unique types and family, not in place, where the
     family declares or stores the value, formulas that depend on it);
   - numbers: units and ranges as `ParameterMeasurement` parses them, and a
     change that formulas would not reproduce exactly is refused;
   - walls and levels: the wall's constraints, joins, room bounding, hosted
     openings and their cuts, dependent plan views, and the warnings Revit
     keeps for openings. A change that needs Revit to regenerate geometry it
     cannot reproduce is refused.
   Value sets are rewritten in place, inserted at their sorted position, or
   created; every changed body is walked again and must read the new value.
   An edit that adds or removes warning elements also rewrites
   `Global/ElemTable` and `Global/Latest` and adds or removes the elements'
   partition records.

The write is refused for workshared or cloud models, releases outside
2020–2027, an element id width that doesn't match the release, a schema
without the framing classes, broken framing, or a stored value that disagrees
with the XML. Refusal codes follow RvtIO's
(`workshared-model`, `cloud-model`, `unverified-parameter-storage`, …).

## Checks done (2026-12-10)

| Check | RAC 2025 | School 2025 | Snowdon 2025 | UNBC 2027 |
| --- | --- | --- | --- | --- |
| Every paged stream verifies; every full page re-encodes to Revit's check bytes | yes | yes | yes | yes |
| A no-op container patch is byte-identical to the source | yes | yes | yes | yes |
| Partition walk (all CRCs, Adler-32s, census) | yes (257,712 records) | yes | yes | yes |
| `PROJECT_NAME` written, read back by Reviter | yes | yes | yes | yes |
| RvtIO's `save-as --check` accepts the written file (parity, framing, checksums) | yes | yes | yes | yes |
| RvtIO's full reader shows the new value | yes (`-1006317: "Sample House - edited"`) | — | — | — |
| Reviter converts the written file to the same geometry as the source | yes (94 meshes, 207,430 triangles, 959 elements) | — | — | — |
| Record walk ends exactly at the end of every element body (block 0) | 8,327 / 8,327 | 17,524 / 17,524 | 46,301; 1,333 entity records read through the root only | 74,438 / 74,438 |
| Mark created, Comments added, Mark replaced; record bodies byte-identical to RvtIO's `set-parameter` | yes (wall 423099, all three steps) | test passes | — | yes (wall 978605, Mark created) |
| RvtIO's `save-as --check` accepts the Mark/Comments file | yes | — | — | yes |
| RvtIO's full reader shows the new Mark and Comments | yes | — | — | — |
| Opened in Revit | **not done** | | | |

Other findings:
- Applying the record body that RvtIO wrote to our partition editor gives the
  same records as RvtIO's output.
- The container writer gives the same streams as RvtIO for that edit.
- On UNBC, `PROJECT_NUMBER` is refused because the `.project.xml` has no such
  field, so the stored value cannot be cross-checked.
- Snowdon's multi-line address is stored with a CRLF, and Revit writes that
  CRLF raw into the XML. New values may contain CRLF line breaks, written the
  same way; a lone CR or LF and other control characters are refused.

- None of UNBC's 9,274 walls has a Mark yet, so on UNBC only the "create a
  store" path was compared with RvtIO; the insert and replace paths were
  compared on RAC.

Timing with Node 22: a Project Information edit takes about 6 s on RAC and
School, 31 s on Snowdon and 25 s on UNBC (a 69 MB partition). A Mark edit on
UNBC takes 28 s (RvtIO: 15 s). Each partition is inflated and checked more than
once, and finding an element scans every partition.

Tests:
- `tests/rvt-write-container.test.ts`, `tests/rvt-write-partition.test.ts` and
  `tests/rvt-write-element-text.test.ts` run on synthetic data (the last uses
  a hand-built six-class schema for the record walk).
- Set `RVT_WRITE_SOURCE_RVT=<a Revit-saved .rvt>` to add the real-file checks:
  the walk over every record, Project Information, and Mark/Comments on the
  first wall that can be written.

## Checked against RvtIO (2026-12-14)

Each edit below was run through RvtIO's `set-parameter`, `edit-parameters` or
`set-family-parameter` (commit `01b3a9e`) and through Reviter. "Agree" means
the same outcome and, for a refusal, the same code and message. Where both
wrote, every changed partition record and every other changed stream was
byte-identical, except the ProjectInformation ZIP wrapper described in step 4.

**The Autodesk sample models** (RAC, School, Snowdon, UNBC):

| Edits | Agree | Written by both |
| --- | --- | --- |
| Mark and Comments on walls and family instances (RAC) | 132 / 132 | 59 |
| Type identity (RAC, School) | 100 / 100 | 76 |
| Level and grid names (all four) | 49 / 49 | 28 |
| Text, integer and Yes/No project and shared parameters (all four) | 28 / 28 | 18 |
| Cost, numbers with units, shared parameters, Project Information, clearing, images, read-only parameters (all four) | 220 / 220 | 64 |
| Numbers with units, Cost and images, a second selection (all four) | 353 / 353 | 79 |
| Values declared inside loaded families (all four) | 186 / 186 | 106 |
| Global parameters (Snowdon, the only sample with globals) | 33 / 33 | 0 |
| Wall heights, offsets and constraints, and level elevations (all four) | 632 / 632 | 0 |
| Linked images and outputs in another folder | 24 / 24 | — |

**Small test projects and families built by RvtIO's own test suite**
(`tests/rvtio-synthetic-reference.test.ts`, which runs on every test run):

| Edits or batches | Agree | Written by both |
| --- | --- | --- |
| Wall heights, offsets, constraints and hosted openings (12 projects) | 296 / 296 | 78 |
| Level elevations, with dependent walls, openings and plan views (8 projects) | 210 / 210 | 55 |
| Global parameters, including the values they drive | 106 / 106 | 68 |
| Project, shared and loaded-family parameters, with units, materials, family types and clearing | 196 / 196 | 121 |
| Built-in parameters on family types and instances | 122 / 122 | 56 |
| `.rfa` family-type parameters (97 families) | 97 / 97 | 56 |
| Total | 1,027 / 1,027 | 434 |

What this does and does not show:
- On the sample models RvtIO refuses every wall-height, level-elevation and
  global-parameter edit tried, so for those writers the sample models confirm
  only the refusals. Their writes were compared on RvtIO's test projects
  above, which are small but were built to exercise them.
- The path that adds or removes opening-warning elements (and rewrites
  `Global/ElemTable` and `Global/Latest`) is reached by no edit RvtIO writes
  in either set: it was ported line by line but never compared.
- No sample model binds a material or family-type parameter, and only plain
  numbers and areas among the unit types could be written; materials, family
  types, lengths, angles and slopes are covered only by RvtIO's test projects
  and by the unit tests (`tests/rvtio-parameter-measurement.test.ts`, checked
  against .NET on 32,836 values).
- No sample has a multi-segment grid.

`tests/rvt-write-reference.test.ts` replays 26 of the sample-model edits
through both Reviter's earlier writers and the port; set
`RVT_BENCHMARK_INPUTS` to the folder holding the sample models to run it.

## Not written

As in RvtIO, everything outside the verified owners, categories and storage
is refused rather than guessed. Beyond that, these are not ported:
- RvtIO's downgrade, census, energy-analysis and legacy-conversion writers
  (`Downgrade*`, `Legacy*`, `EnergyAnalysis*`), which are not parameter edits.
- Editing a workshared or cloud model.
