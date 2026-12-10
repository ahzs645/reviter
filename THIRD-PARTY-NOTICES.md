# Third-party notices

Source code adapted from other projects into this repository. Package
dependencies keep their own licences in `node_modules` and are not listed here.

| Component | Files | Licence |
| --- | --- | --- |
| [RvtIO](https://github.com/IOExtend/RvtIO) at `01b3a9e75c876092b8537f24ea6df3272a714e30` | `lib/reviter/rvt-write/page-codec.ts` (port of `src/RvtIO/Writing/PageCodec.cs`); `lib/reviter/rvt-write/partition-stream.ts` (framing from `src/RvtIO/Parsing/PartitionFraming.cs`, editing from `src/RvtIO/Writing/PartitionStreamEditor.cs`); `lib/reviter/rvt-write/project-info.ts` (field list and the paired XML update from `src/RvtIO/Writing/ParameterWriter.cs`); `lib/reviter/rvt-write/record-walker.ts` (port of `src/RvtIO/Parsing/WideBlockWalker.cs`); `lib/reviter/rvt-write/element-text.ts` (text-parameter store edits and checks from `src/RvtIO/Writing/ParameterWriter.cs`); `lib/reviter/rvt-write/source.ts` (release and worksharing checks from `ParameterWriter.cs`) | MIT, copyright (c) 2026 mahach666 |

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
