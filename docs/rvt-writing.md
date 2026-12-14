# Writing RVT files

Reviter can write a small, verified set of changes back into a Revit project
without Revit. The code is in `lib/reviter/rvt-write/`. It is a TypeScript port
of parts of [RvtIO](https://github.com/IOExtend/RvtIO)'s write path (MIT; see
`THIRD-PARTY-NOTICES.md`), and RvtIO was used to check it independently.

**Opening an edited file in Revit is the final check, and it has not been done
yet.** Until it has, treat edited files as candidates, and keep the source.

## What can be written

One command reads or writes every supported parameter, after RvtIO's
`set-parameter`:

```
npm run rvt:set-parameter -- <source.rvt> <output.rvt> <elementId> <PARAMETER> "<value>"
npm run rvt:set-parameter -- <source.rvt> <elementId> <PARAMETER>        # read
```

| PARAMETER | Written on | Writer |
| --- | --- | --- |
| `ALL_MODEL_MARK` | straight walls (`SWall`) in the Walls category; top-level loaded family instances of any category | `element-text.ts` |
| `ALL_MODEL_INSTANCE_COMMENTS` | straight walls; door, window, furniture and generic-model family instances | `element-text.ts` |
| `ALL_MODEL_TYPE_MARK` | wall types (`BasicWallType`); loaded family types of any category | `element-text.ts` |
| `ALL_MODEL_TYPE_COMMENTS`, `ALL_MODEL_DESCRIPTION`, `ALL_MODEL_MANUFACTURER`, `ALL_MODEL_MODEL`, `ALL_MODEL_URL` | wall types; door, window, furniture and generic-model family types | `element-text.ts` |
| `FIRE_RATING` | wall types; door family types | `element-text.ts` |
| `DATUM_TEXT` | the name of a level, grid or multi-segment grid | `datum-name.ts` |
| `PROJECT_NAME`, `PROJECT_NUMBER`, `PROJECT_ADDRESS`, `CLIENT_NAME`, `PROJECT_STATUS`, `PROJECT_ISSUE_DATE` | Project Information (the element id is not used) | `project-info.ts` |
| a positive parameter id | a text, integer or Yes/No project or shared parameter bound to the element's category: walls, floors, roofs, ceilings, rooms, levels, grids and their types, family instances and types | `user-parameter.ts` |

Each class/category restriction is RvtIO's: it is what RvtIO verified against
Revit, and anything outside it is refused. The older
`npm run rvt:project-info` and `npm run rvt:element-text` commands still work.

Every command:
- Never changes the source.
- Never replaces an existing file: it writes a temporary file and links it into
  place.
- Refuses an output in another folder unless you pass `--allow-relocation`,
  because a move changes where relative links resolve.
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
4. **Project Information** (`project-info.ts`). The field is stored twice, in
   the `ProjectInfo` element record and in the `.project.xml` inside the
   `ProjectInformation` ZIP. Both are changed together.
   - **The record.** The record's class tag must be the schema's
     `ProjectInfo`, and there must be exactly one such record in the project's
     own block. The text fields are a table of
     `[u32 count] count × ([i64 built-in id] [u32 n] [n UTF-16 units])`.
     Exactly one offset must parse as a table holding the field. RvtIO finds
     this table with a schema walk instead; this check is narrower.
   - **The XML.** Exactly one `type="system"` XML element must hold the field,
     and its text must equal the stored value. Only that text changes; the rest
     of the XML and the ZIP entry's name, time, date and flags are kept.
5. **Record walk** (`record-walker.ts`, ported from RvtIO's `WideBlockWalker`).
   An element record is read field by field from the class schema in
   `Formats/Latest`: the class chain's stored fields, base class first, then
   every object an owned pointer queued, in queue order. A walk counts only when
   it ends exactly at the end of the body. RvtIO's extensible-storage entity
   schemas are not ported: a record holding an entity is read through its root
   fields only, and the writers refuse it.
6. **Mark, Comments and type identity** (`element-text.ts`, following
   RvtIO's `ParameterWriter` and `LoadedFamilyParameterWriter`). Text values
   live in the element's `m_pParamValueSetAString` store: a sorted array of
   `(m_paramId, m_value)` rows. An existing value is replaced in place; a new
   one is inserted at its sorted position and the count raised; an element
   without a store gets one. The body is walked again and must read the new
   value. The write is refused unless:
   - the element is in `Global/ElemTable` and has exactly one header and one
     body record in the project's own block, and the header is in no design
     option;
   - the owner class and category are among those in the table above;
   - the body walks exactly, with `Element.m_id` equal to the element id;
   - it is no group member;
   - every global-parameter association (`ParamIdPair` rows) is an ordinary one
     to a global parameter of the project, and none controls this parameter
     (`read-only-parameter` if one does);
   - the parameter has at most one value row anywhere, in the text store;
   - a first value needs a record without extensible-storage entities.

   For a family instance or type, the family checks (`family-checks.ts`)
   must also hold:
   - an instance is top-level (`m_superInstanceId` -1);
   - its master type, its effective type and its loaded family are unique;
   - the family is not in place and has the element's category;
   - the family does not declare its own value for the parameter;
   - the instance, or the type and every type derived from its master, stores
     the parameter only in its value sets.

   Some families declare an identity field themselves and keep the value in
   each type's own `FamilyParams` row instead of a value set. On a door,
   window, furniture or generic-model type, that row is rewritten, and so is
   the stored copy in each derived type, which must hold the same value. The
   field must not be used by a family formula.
7. **Datum names** (`datum-name.ts`, following RvtIO's `DatumNameWriter`).
   The name is trimmed and must not be empty or hold any of
   `` {}[]|;<>?`~\: `` or a tab or line break.
   - Every `Level`, `Grid` and `GridChain` must walk exactly and have one
     saved name: `DatumPlane.m_text`, or `GridChain.commonText` for a chain.
   - No other level (for a level), or grid or chain (for a grid), may already
     have the name.
   - A grid inside a multi-segment grid is `read-only-parameter`.
   - Renaming the multi-segment grid renames each member as well. Its member
     map (`m_curveTagToGridsInChain`) must list exactly the grids that point to
     it and share its name.
   - Each renamed datum needs a main-model header in its own category and
     partition, no group membership, and the association check above.
8. **Project and shared parameters** (`user-parameter.ts`, following RvtIO's
   `UserParameterWriter`).
   - The definition (`ParamElemProject` or `ParamElemExternal`) must walk
     exactly and not be read-only.
   - Exactly one of its `ParamBinding`s must name the element's category, as
     an instance binding for an instance and a type binding for a type.
   - Values go into the value set of their storage: `ParamValueSetAString`
     for text, `ParamValueSetInt` for integer and Yes/No.
   - Integer values must lie within the definition's bounds; Yes/No takes 0
     or 1.
   - On a family instance or type, the parameter must be bound in the
     project, and the family checks of step 6 apply.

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

Each edit below was run through both RvtIO's `set-parameter` (commit
`01b3a9e`) and Reviter. Every edit gave the same outcome, with the same
refusal code where refused. Where both wrote, the changed streams and the
changed partition records were byte-identical.

| Writer | Model | Edits | Written by both | Not written by either | Disagreements |
| --- | --- | --- | --- | --- | --- |
| Mark, Comments on walls and family instances (22 categories) | RAC | 132 | 59 | 73 | 0 |
| Type identity on wall and family types (11 categories) | RAC | 52 | 38 | 14 | 0 |
| Type identity on wall and family types | School | 48 | 38 | 10 | 0 |
| Datum names (levels, grids; duplicates, prohibited characters, unchanged) | RAC, School, Snowdon, UNBC | 49 | 28 | 21 (2 of them unchanged values) | 0 |
| Project/shared parameters (room text, door text and Yes/No, refusals) | RAC, School, Snowdon | 27 | 18 | 9 | 0 |

The refusals include family instances in categories whose Comments RvtIO has
not verified, group members, a Yes/No value of 2 or "yes", an area or a wall
outside the parameter's bindings, a duplicate level name and a missing
element.

Not covered by the samples: no sample has a multi-segment grid, so that path
was not compared. The only bound parameters on owners RvtIO supports are room
text parameters and School's door text and Yes/No parameters, so integer
bounds other than 0–1 were checked only by the unit test.

`tests/rvt-write-reference.test.ts` replays 26 of these edits against
`tests/fixtures/rvtio-write-reference.json`, which records RvtIO's outcome and
the SHA-256 of every record it changed. Set `RVT_BENCHMARK_INPUTS` to the
folder holding the sample models to run it.

## Not yet written

These RvtIO operations are not ported yet; each needs its storage checks
ported and compared against RvtIO's output before it is added:
- **Numbers with units, Cost and Currency** (`ParameterMeasurement`,
  `ParameterFormulaEvaluator.VerifyStableChange`), **materials** and **family
  type references** (`ProjectFamilyReference`) in project and shared
  parameters; **clearing** a shared parameter value.
- **Values of parameters declared inside a loaded family**
  (`LoadedFamilyParameterWriter.Plan`, with formula re-evaluation).
- **Global parameters** (`GlobalParameterWriter`, which also updates every
  element a global drives).
- **Level elevation** (`LevelElevationWriter`). Moving a level also moves
  dependent walls, openings, plan views and sketch planes, through
  `WallHeightWriter`.
- **Wall heights and openings** (`WallHeightWriter`, about 1,600 lines with
  the opening and warning checks).
- **Images** (`ALL_MODEL_IMAGE`, `ALL_MODEL_TYPE_IMAGE`).
- **Family (`.rfa`) edits** (`StandaloneFamilyParameterWriter`).
- `Global/*` stream rewrites and extensible-storage entity schemas in the
  record walk.
