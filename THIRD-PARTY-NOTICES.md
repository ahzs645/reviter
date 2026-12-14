# Third-party notices

Source code adapted from other projects into this repository. Package
dependencies keep their own licences in `node_modules` and are not listed here.

| Component | Files | Licence |
| --- | --- | --- |
| [RvtIO](https://github.com/IOExtend/RvtIO) at `01b3a9e75c876092b8537f24ea6df3272a714e30` | `lib/reviter/rvt-write/page-codec.ts` (port of `src/RvtIO/Writing/PageCodec.cs`); `lib/reviter/rvt-write/partition-stream.ts` (framing from `src/RvtIO/Parsing/PartitionFraming.cs`, editing from `src/RvtIO/Writing/PartitionStreamEditor.cs`); `lib/reviter/rvt-write/project-info.ts` (field list and the paired XML update from `src/RvtIO/Writing/ParameterWriter.cs`); `lib/reviter/rvt-write/record-walker.ts` (port of `src/RvtIO/Parsing/WideBlockWalker.cs`); `lib/reviter/rvt-write/element-text.ts` (text-parameter store edits, type identity and checks from `src/RvtIO/Writing/ParameterWriter.cs`); `lib/reviter/rvt-write/element-checks.ts` (main-model header and global-parameter association checks from `ParameterWriter.cs` and `src/RvtIO/Writing/GlobalParameterWriter.cs`); `lib/reviter/rvt-write/family-checks.ts` (loaded-family ownership and storage checks from `src/RvtIO/Writing/LoadedFamilyParameterWriter.cs` and `ParameterWriter.cs`); `lib/reviter/rvt-write/datum-name.ts` (from `src/RvtIO/Writing/DatumNameWriter.cs` and `src/RvtIO/Parsing/GridAxisReader.cs`); `lib/reviter/rvt-write/user-parameter.ts` (from `src/RvtIO/Writing/UserParameterWriter.cs`); `lib/reviter/rvt-write/source.ts` (release and worksharing checks from `ParameterWriter.cs`; the element table from `src/RvtIO/Parsing/PagedGzipStream.cs`); `lib/reviter/rvt-write/rvtio/` (a near line-by-line port of the parameter writers in `src/RvtIO/Writing` — `ParameterWriter`, `UserParameterWriter`, `ParameterMeasurement`, `ParameterFormulaEvaluator`, `FormulaParameterStorage`, `ProjectFamilyReference`, `LoadedFamilyParameterWriter`, `FamilyFormulaPropagation`, `GlobalParameterWriter`, `StandaloneFamilyParameterWriter`, `DatumNameWriter`, `ImportedImageReference`, `LinkedImageReference`, `LevelElevationWriter`, `WallHeightWriter`, the `WallOpening*` writers, `WallGeometryArchive`, `PagedStreamCodec`, `GzipMember` and the `SetParameters` path of `RvtWriter` — and of the parsing they use in `src/RvtIO/Parsing`, including `WideBlockWalker`, `TfSchemaReader`, `ElemTableLayout`, `PagedGzipStream` and `BasicFileInfoReader`; each file names its C# source); `scripts/rvt-set-parameter.ts` (command shape of `set-parameter`, `set-family-parameter` and `edit-parameters` in `src/RvtIO.Cli`); `tests/fixtures/rvtio-dotnet-number-vectors.json` and `tests/fixtures/rvtio-synthetic-*` (outputs of RvtIO and .NET, and test projects built by RvtIO's test suite) | MIT, copyright (c) 2026 mahach666 |
| [rvt-rs](https://github.com/DrunkOnJava/rvt-rs) 0.29.0 at `4980cbefe7a3bc7ed8bae4dd03c7e6aef3cf3a99` | `lib/rvt-rs/` (WebAssembly build made by `scripts/rebuild-rvt-rs.mjs`; its own `LICENSE`, `NOTICE` and `provenance.json` are kept beside it) | Apache-2.0 |

## RvtIO

```
MIT License

Copyright (c) 2026 mahach666

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
