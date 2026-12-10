# Writing RVT files

Reviter can write a small, verified set of changes back into a Revit project
without Revit. The code is in `lib/reviter/rvt-write/`. It is a TypeScript port
of parts of [RvtIO](https://github.com/IOExtend/RvtIO)'s write path (MIT; see
`THIRD-PARTY-NOTICES.md`), and RvtIO was used to check it independently.

**Opening an edited file in Revit is the final check, and it has not been done
yet.** Until it has, treat edited files as candidates, and keep the source.

## What can be written

| Change | Command |
| --- | --- |
| Project Information text: `PROJECT_NAME`, `PROJECT_NUMBER`, `PROJECT_ADDRESS`, `CLIENT_NAME`, `PROJECT_STATUS`, `PROJECT_ISSUE_DATE` | `npm run rvt:project-info -- <source.rvt> <output.rvt> <FIELD> "<value>"` |
| Mark (`ALL_MODEL_MARK`) and Comments (`ALL_MODEL_INSTANCE_COMMENTS`) on a straight wall | `npm run rvt:element-text -- <source.rvt> <output.rvt> <elementId> <PARAMETER> "<value>"` |

To read the values, leave out the output and the new value:
`npm run rvt:project-info -- <source.rvt>` or
`npm run rvt:element-text -- <source.rvt> <elementId>`.

Both commands:
- Never changes the source.
- Never replaces an existing file: it writes a temporary file and links it into
  place.
- Refuses an output in another folder unless you pass `--allow-relocation`,
  because a move changes where relative links resolve.
- Exits with code 3 and a refusal code when the file is outside what has been
  verified.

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
6. **Mark and Comments** (`element-text.ts`, following RvtIO's
   `ParameterWriter`). Text values live in the element's
   `m_pParamValueSetAString` store: a sorted array of
   `(m_paramId, m_value)` rows. An existing value is replaced in place; a new
   one is inserted at its sorted position and the count raised; a wall without
   a store gets one. The body is walked again and must read the new value. The
   write is refused unless:
   - the element has exactly one header and one body record in the project's
     own block;
   - the header is in the Walls category and in no design option;
   - the body is an `SWall` that walks exactly, with `Element.m_id` equal to
     the element id;
   - it is no group member and has no global-parameter association;
   - the store and its rows have the expected classes, and the parameter has
     at most one row.

   Loaded family instances (doors, furniture, curtain-wall panels…) are
   refused with `unsupported-parameter-owner`: RvtIO checks the family's own
   parameter declarations first, and that check is not ported.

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

## Not yet written

These RvtIO operations are not ported yet:
- Mark and Comments on anything but straight walls (family instances need the
  family parameter check), and type identity fields.
- Project and shared parameters.
- Global parameters.
- Level elevation, datum names and wall heights.
- Family (`.rfa`) edits.
- `Global/*` stream rewrites.
- Extensible-storage entity schemas in the record walk.

The record walker they need is now in place; each still needs its own
storage checks ported from RvtIO and compared against RvtIO's output.
