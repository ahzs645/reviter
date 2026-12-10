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

To read the six fields, give only the source:
`npm run rvt:project-info -- <source.rvt>`.

The command:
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

Timing with Node 22: an edit takes about 6 s on RAC and School, 31 s on
Snowdon and 25 s on UNBC (a 69 MB partition). Each partition is inflated and checked more than once.

Tests:
- `tests/rvt-write-container.test.ts` and `tests/rvt-write-partition.test.ts`
  run on synthetic data.
- Set `RVT_WRITE_SOURCE_RVT=<a Revit-saved .rvt>` to add the real-file checks.

## Not yet written

These RvtIO operations are not ported:
- Comments, Mark and type identity fields on elements.
- Project and shared parameters.
- Global parameters.
- Level elevation, datum names and wall heights.
- Family (`.rfa`) edits.
- `Global/*` stream rewrites.

Most of them need RvtIO's schema-driven record walker (`WideBlockWalker`),
which is the next piece to port.
