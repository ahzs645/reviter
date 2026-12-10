import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import CFB from "cfb";

import {
  isRevitChecksumPagedStream,
  REVIT_PAGE_PAYLOAD_BYTES,
  REVIT_STORED_PAGE_BYTES,
  stripRevitPageChecksums,
} from "../lib/reviter/revit-container.ts";
import {
  CfbError,
  patchCompoundFile,
  readCfbLayout,
  readCfbStream,
  verifyPatchedCompoundFile,
} from "../lib/reviter/rvt-write/cfb-patch.ts";
import {
  encodePages,
  encodePagesPadded,
  fullPageTrailer,
  PAGE_MIN_TAIL_LENGTH,
  pagePadding,
  verifyPages,
} from "../lib/reviter/rvt-write/page-codec.ts";

/** Deterministic bytes that do not repeat with a short period. */
function noise(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length);
  let state = seed >>> 0 || 1;
  for (let i = 0; i < length; i += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    out[i] = state & 0xff;
  }
  return out;
}

test("encoded pages verify, strip back to their content and reject flipped bits", () => {
  const lengths = [
    PAGE_MIN_TAIL_LENGTH,
    81,
    300,
    1_000,
    4_000,
    20_000,
    REVIT_PAGE_PAYLOAD_BYTES - 1,
    REVIT_PAGE_PAYLOAD_BYTES + 5_000,
    2 * REVIT_PAGE_PAYLOAD_BYTES + 60_000,
  ];
  for (const [i, length] of lengths.entries()) {
    const content = noise(length, 17 + i);
    const stored = encodePages(content);
    assert.deepEqual(verifyPages(stored), { status: "valid", page: Math.floor(stored.length / REVIT_STORED_PAGE_BYTES) }, `length ${length}`);
    const stripped = stripRevitPageChecksums(stored);
    assert.deepEqual(stripped.subarray(0, length), content, `length ${length} strips to its content`);

    const flipped = stored.slice();
    flipped[Math.floor(length / 2)] ^= 0x10;
    assert.notEqual(verifyPages(flipped).status, "valid", `length ${length} detects a flipped payload bit`);
    const parity = stored.slice();
    parity[stored.length - 3] ^= 0x01;
    assert.notEqual(verifyPages(parity).status, "valid", `length ${length} detects a flipped check bit`);
  }
});

test("page padding makes every content length encodable", () => {
  for (const length of [1, 10, 43, 44, 45, REVIT_PAGE_PAYLOAD_BYTES, REVIT_PAGE_PAYLOAD_BYTES + 1]) {
    const content = noise(length, length);
    const stored = encodePagesPadded(content);
    assert.equal(verifyPages(stored).status, "valid", `length ${length}`);
    assert.deepEqual(stripRevitPageChecksums(stored).subarray(0, length), content);
    const padded = length + pagePadding(length);
    assert.ok(padded >= length);
  }
  assert.throws(() => encodePages(new Uint8Array(10)), RangeError);
  assert.throws(() => encodePages(new Uint8Array(REVIT_PAGE_PAYLOAD_BYTES)), RangeError);
});

test("the full-page trailer is the check-byte tail of an encoded page", () => {
  const content = noise(REVIT_PAGE_PAYLOAD_BYTES + 100, 3);
  const stored = encodePages(content);
  assert.deepEqual(
    fullPageTrailer(content.subarray(0, REVIT_PAGE_PAYLOAD_BYTES)),
    stored.subarray(REVIT_PAGE_PAYLOAD_BYTES, REVIT_STORED_PAGE_BYTES),
  );
});

/** A version 3 compound file (512-byte sectors) written by the independent `cfb` package. */
function sampleCompoundFile(largeStreamBytes: number): Uint8Array {
  const container = CFB.utils.cfb_new();
  CFB.utils.cfb_add(container, "/BasicFileInfo", noise(900, 1));
  CFB.utils.cfb_add(container, "/ProjectInformation", noise(1_001, 2));
  CFB.utils.cfb_add(container, "/Formats/Latest", noise(9_000, 3));
  CFB.utils.cfb_add(container, "/Partitions/14", noise(largeStreamBytes, 4));
  CFB.utils.cfb_add(container, "/Partitions/15", noise(5_000, 5));
  return new Uint8Array(CFB.write(container, { type: "array" }) as number[]);
}

/** A stream as the `cfb` package reads it. */
function cfbPackageStream(file: Uint8Array, path: string): Uint8Array | undefined {
  const container = CFB.read(file, { type: "array" });
  const index = container.FullPaths.findIndex((full) => full === `Root Entry/${path}`);
  return index < 0 ? undefined : new Uint8Array(container.FileIndex[index]!.content as ArrayLike<number>);
}

function streamsOf(file: Uint8Array): Map<string, Uint8Array> {
  const layout = readCfbLayout(file);
  return new Map(
    layout.entries.filter((entry) => entry.kind === "stream").map((entry) => [entry.path, readCfbStream(file, entry.path, layout)]),
  );
}

test("the compound file reader agrees with the cfb package", () => {
  const file = sampleCompoundFile(70_000);
  const ours = streamsOf(file);
  const theirs = CFB.read(file, { type: "array" });
  let streams = 0;
  theirs.FullPaths.forEach((path, i) => {
    const entry = theirs.FileIndex[i]!;
    if (entry.type !== 2) return;
    streams += 1;
    assert.deepEqual(ours.get(path.replace(/^Root Entry\//, "")), new Uint8Array(entry.content as ArrayLike<number>), path);
  });
  assert.equal(streams, ours.size);
});

test("patching replaces only the named streams and keeps every other byte", () => {
  const source = sampleCompoundFile(70_000);
  const before = streamsOf(source);
  const replacements = new Map<string, Uint8Array>([
    ["ProjectInformation", noise(1_014, 9)],
    ["Partitions/14", noise(69_488, 10)],
  ]);
  const written = patchCompoundFile(source, replacements);
  verifyPatchedCompoundFile(source, written, replacements);
  const after = streamsOf(written);
  for (const [path, bytes] of before) {
    assert.deepEqual(after.get(path), replacements.get(path) ?? bytes, path);
  }
  assert.deepEqual(cfbPackageStream(written, "ProjectInformation"), replacements.get("ProjectInformation"));
  assert.deepEqual(cfbPackageStream(written, "Partitions/14"), replacements.get("Partitions/14"));

  // Untouched streams keep their sectors: the byte ranges of Partitions/15 do not move.
  const layoutBefore = readCfbLayout(source);
  const layoutAfter = readCfbLayout(written);
  const untouched = (layout: typeof layoutBefore) => layout.entries.find((entry) => entry.path === "Partitions/15")!;
  assert.equal(untouched(layoutAfter).start, untouched(layoutBefore).start);
});

test("patching grows the FAT and DIFAT, moves streams across the mini cutoff and zeroes freed sectors", () => {
  // 7.5 MB in 512-byte sectors needs more than the 109 FAT sectors the header lists, so DIFAT sectors are added.
  const source = sampleCompoundFile(70_000);
  const secret = new TextEncoder().encode("SECRET-PROJECT-NAME".repeat(60));
  const withSecret = patchCompoundFile(source, new Map([["ProjectInformation", secret]]));
  const replacements = new Map<string, Uint8Array>([
    ["Partitions/14", noise(7_500_000, 11)],
    ["ProjectInformation", noise(5_000, 12)],
    ["Formats/Latest", noise(100, 13)],
    ["BasicFileInfo", new Uint8Array(0)],
  ]);
  const written = patchCompoundFile(withSecret, replacements);
  verifyPatchedCompoundFile(withSecret, written, replacements);
  const layout = readCfbLayout(written);
  assert.ok(layout.fatSectors.length > 109);
  assert.ok(layout.difatSectors.length > 0);
  const text = new TextDecoder("latin1").decode(written);
  assert.equal(text.includes("SECRET-PROJECT"), false, "the replaced stream does not survive in free space");
  assert.deepEqual(cfbPackageStream(written, "Partitions/14"), replacements.get("Partitions/14"));
  assert.deepEqual(cfbPackageStream(written, "ProjectInformation"), replacements.get("ProjectInformation"));
});

test("patching refuses storages and missing streams", () => {
  const source = sampleCompoundFile(70_000);
  assert.throws(() => patchCompoundFile(source, new Map([["Partitions", new Uint8Array(1)]])), CfbError);
  assert.throws(() => patchCompoundFile(source, new Map([["Missing", new Uint8Array(1)]])), CfbError);
  assert.throws(() => readCfbLayout(new Uint8Array(1024)), CfbError);
});

const sourceRvt = process.env.RVT_WRITE_SOURCE_RVT;

test(
  "a Revit-saved file: every paged stream verifies and re-encodes to the same check bytes, and a no-op patch is byte-identical",
  { skip: !sourceRvt },
  () => {
    const file = new Uint8Array(readFileSync(sourceRvt!));
    const layout = readCfbLayout(file);
    let paged = 0;
    for (const entry of layout.entries) {
      if (entry.kind !== "stream" || !isRevitChecksumPagedStream(entry.path)) continue;
      paged += 1;
      const stored = readCfbStream(file, entry.path, layout);
      assert.equal(verifyPages(stored).status, "valid", entry.path);
      for (let at = 0; at + REVIT_STORED_PAGE_BYTES <= stored.length; at += REVIT_STORED_PAGE_BYTES) {
        assert.deepEqual(
          fullPageTrailer(stored.subarray(at, at + REVIT_PAGE_PAYLOAD_BYTES)),
          stored.subarray(at + REVIT_PAGE_PAYLOAD_BYTES, at + REVIT_STORED_PAGE_BYTES),
          `${entry.path} page at ${at}`,
        );
      }
    }
    assert.ok(paged > 0);
    const same = patchCompoundFile(file, new Map());
    assert.deepEqual(same, file);
  },
);
