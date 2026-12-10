import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { stripRevitPageChecksums } from "../lib/reviter/revit-container.ts";
import { readCfbLayout, readCfbStream } from "../lib/reviter/rvt-write/cfb-patch.ts";
import { encodePagesPadded } from "../lib/reviter/rvt-write/page-codec.ts";
import {
  adler32,
  editPartition,
  MAX_SEGMENT_BODY_BYTES,
  PartitionFramingError,
  readPartition,
  rvtGzipMember,
  type PartitionTags,
} from "../lib/reviter/rvt-write/partition-stream.ts";
import {
  PROJECT_INFO_FIELDS,
  readProjectInfoField,
  RvtWriteRefused,
  setProjectInfoField,
} from "../lib/reviter/rvt-write/project-info.ts";

const TAGS: PartitionTags = { contentMarker: 913, contentKey: 912, segmentMarker: 3801, segmentCheckback: 3794, signatureMarker: 3822 };

class Bytes {
  parts: number[] = [];
  u16(value: number): this {
    this.parts.push(value & 0xff, value >>> 8);
    return this;
  }
  u32(value: number): this {
    for (let i = 0; i < 4; i += 1) this.parts.push((value >>> (8 * i)) & 0xff);
    return this;
  }
  u64(value: bigint): this {
    for (let i = 0n; i < 8n; i += 1n) this.parts.push(Number((value >> (8n * i)) & 0xffn));
    return this;
  }
  raw(bytes: ArrayLike<number>): this {
    for (let i = 0; i < bytes.length; i += 1) this.parts.push(bytes[i]!);
    return this;
  }
  done(): Uint8Array {
    return Uint8Array.from(this.parts);
  }
}

function record(channel: number, owner: bigint, body: Uint8Array): Uint8Array {
  const out = new Bytes().u64(owner);
  if (channel !== 101) out.u32(adler32(body));
  return out.u32(body.length).raw(body).u32(body.length).done();
}

function segment(out: Bytes, channel: number, records: Array<[bigint, Uint8Array]>): void {
  const inflated = new Bytes();
  for (const [owner, body] of records) inflated.raw(record(channel, owner, body));
  const member = rvtGzipMember(inflated.done());
  const size = member.length + 8;
  const bodyBytes = records.reduce((sum, [, body]) => sum + body.length, 0);
  out.u16(TAGS.segmentMarker).u32(0x40).u32(records.length).u32(size).u32(bodyBytes).u32(channel).u32(77);
  out.raw(member).u16(TAGS.segmentCheckback).u32(size);
}

function block(out: Bytes, key: Uint8Array | null, owners: bigint[], bodyOf: (channel: number, owner: bigint) => Uint8Array): void {
  out.u16(TAGS.contentMarker).u32(key ? 0xffffffff : 0);
  if (key) out.u16(TAGS.contentKey);
  out.u32(owners.length);
  if (key) out.raw(key);
  for (const channel of [101, 102, 103]) {
    segment(out, channel, [...owners.map((owner): [bigint, Uint8Array] => [owner, bodyOf(channel, owner)]), [0xffffffffffffffffn, new Uint8Array(0)]]);
  }
  out.u16(TAGS.segmentMarker).u32(0).u32(0).u32(0).u32(0);
  // A signed block: 3 signature bytes and 2 UTF-16 units.
  out.u16(TAGS.signatureMarker).u32(3).raw([1, 2, 3]).u32(2).raw([65, 0, 66, 0]);
}

function body(channel: number, owner: bigint, length = 40): Uint8Array {
  return Uint8Array.from({ length }, (_, i) => (Number(owner) * 31 + channel * 7 + i) & 0xff);
}

function samplePartition(): Uint8Array {
  const out = new Bytes().u32(9).u32(0);
  block(out, null, [10n, 11n, 12n], (channel, owner) => body(channel, owner));
  block(out, Uint8Array.from({ length: 16 }, (_, i) => i + 1), [10n, 20n], (channel, owner) => body(channel, owner, 25));
  out.u16(TAGS.contentMarker).u32(0).u32(0xffffffff);
  return encodePagesPadded(out.done());
}

test("a partition stream reads back every record with its block, channel and owner", () => {
  const records = readPartition(samplePartition(), TAGS, 8);
  // 3 channels x (3 + terminator) in the project block, 3 x (2 + terminator) in the family block.
  assert.equal(records.length, 21);
  assert.deepEqual(new Set(records.map((entry) => entry.key)), new Set(["", "0102030405060708090A0B0C0D0E0F10"]));
  const target = records.find((entry) => entry.block === 0 && entry.channel === 102 && entry.owner === 11n)!;
  assert.deepEqual(target.body, body(102, 11n));
});

test("editing one record rebuilds only its chain and unsigns only its block", () => {
  const source = samplePartition();
  const replacement = Uint8Array.from({ length: 333 }, (_, i) => i & 0xff);
  const edited = editPartition(source, TAGS, 8, [{ block: 0, channel: 102, owner: 11n, body: replacement }]);
  const before = readPartition(source, TAGS, 8);
  const after = readPartition(edited, TAGS, 8);
  assert.equal(after.length, before.length);
  after.forEach((entry, i) => {
    const want = entry.block === 0 && entry.channel === 102 && entry.owner === 11n ? replacement : before[i]!.body;
    assert.deepEqual(entry.body, want);
  });
  const raw = stripRevitPageChecksums(edited);
  const text = Buffer.from(raw).toString("latin1");
  // The keyed (family) block keeps its signature; the edited project block carries an empty one.
  const signed = Buffer.from([0xee, 0x0e, 3, 0, 0, 0, 1, 2, 3]).toString("latin1");
  const unsigned = Buffer.from([0xee, 0x0e, 0, 0, 0, 0, 0, 0, 0, 0]).toString("latin1");
  assert.equal(text.split(signed).length - 1, 1);
  assert.equal(text.split(unsigned).length - 1, 1);
});

test("a record body over 128 KiB is written as a multi-segment chain", () => {
  const big = Uint8Array.from({ length: 2 * MAX_SEGMENT_BODY_BYTES + 1234 }, (_, i) => (i * 13) & 0xff);
  const edited = editPartition(samplePartition(), TAGS, 8, [{ block: 1, channel: 103, owner: 20n, body: big }]);
  const after = readPartition(edited, TAGS, 8).find((entry) => entry.block === 1 && entry.channel === 103 && entry.owner === 20n)!;
  assert.deepEqual(after.body, big);
});

test("edits must name exactly one existing record", () => {
  const source = samplePartition();
  const edit = { block: 0, channel: 102, owner: 99n, body: new Uint8Array(4) };
  assert.throws(() => editPartition(source, TAGS, 8, [edit]), PartitionFramingError);
  const twice = { ...edit, owner: 10n };
  assert.throws(() => editPartition(source, TAGS, 8, [twice, twice]), PartitionFramingError);
  assert.throws(() => editPartition(source, TAGS, 8, [{ ...edit, owner: 0xffffffffffffffffn }]), PartitionFramingError);
});

test("a flipped payload byte or a wrong record checksum is refused", () => {
  const source = samplePartition();
  const flipped = source.slice();
  flipped[60] ^= 0x01;
  assert.throws(() => readPartition(flipped, TAGS, 8), PartitionFramingError);
  // Same stream framed with a different class number for the segment marker.
  assert.throws(() => readPartition(source, { ...TAGS, segmentMarker: 1 }, 8), PartitionFramingError);
});

const sourceRvt = process.env.RVT_WRITE_SOURCE_RVT;

test("Project Information fields are written into a Revit-saved file and read back", { skip: !sourceRvt }, () => {
  const file = new Uint8Array(readFileSync(sourceRvt!));
  const previous = readProjectInfoField(file, "PROJECT_NAME");
  const value = `${previous} – edited & <checked>`;
  const result = setProjectInfoField(file, "PROJECT_NAME", value);
  assert.equal(result.previous, previous);
  assert.equal(readProjectInfoField(result.bytes, "PROJECT_NAME"), value);
  assert.deepEqual(new Set(result.changedStreams), new Set([result.partition, "ProjectInformation"]));

  const before = readCfbLayout(file);
  const after = readCfbLayout(result.bytes);
  for (const entry of before.entries) {
    if (entry.kind !== "stream" || result.changedStreams.includes(entry.path)) continue;
    assert.deepEqual(readCfbStream(result.bytes, entry.path, after), readCfbStream(file, entry.path, before), entry.path);
  }
  // Other fields keep their values.
  for (const field of Object.keys(PROJECT_INFO_FIELDS) as Array<keyof typeof PROJECT_INFO_FIELDS>) {
    if (field === "PROJECT_NAME") continue;
    let old: string | undefined;
    try {
      old = readProjectInfoField(file, field);
    } catch {
      continue;
    }
    assert.equal(readProjectInfoField(result.bytes, field), old, field);
  }

  assert.deepEqual(setProjectInfoField(file, "PROJECT_NAME", previous).bytes, file);
  assert.throws(() => setProjectInfoField(file, "PROJECT_NAME", "bad\u0001text"), RvtWriteRefused);
  assert.throws(() => setProjectInfoField(file, "PROJECT_ADDRESS", "lone\nline feed"), RvtWriteRefused);
  const address = setProjectInfoField(file, "PROJECT_ADDRESS", "3333 University Way\r\nPrince George, BC");
  assert.equal(readProjectInfoField(address.bytes, "PROJECT_ADDRESS"), "3333 University Way\r\nPrince George, BC");
  assert.throws(() => setProjectInfoField(file, "PROJECT_NAME", "half \ud800 pair"), RvtWriteRefused);
});
