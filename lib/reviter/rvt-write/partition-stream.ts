/**
 * Reader and record-level editor of a stored `Partitions/<n>` stream.
 *
 * Framing (format 9), with the marker classes looked up by name in the file's
 * own `Formats/Latest` because their numbers change between releases:
 *
 *   stream   := u32 9, u32 0, block*, terminal
 *   block    := u16 ContentMarker, u32 pointer (0 = the project's own map,
 *               0xFFFFFFFF = a keyed block, one per loaded family document),
 *               [pointer != 0: u16 ContentKey], u32 owner count,
 *               [pointer != 0: 16-byte key], segment*, empty segment,
 *               u16 SignatureMarker, u32 n, n bytes, u32 m, 2m bytes
 *   terminal := ContentMarker, pointer 0, owner count 0xFFFFFFFF
 *   segment  := u16 SegmentMarker, u32 flags, u32 record count, u32 size,
 *               u32 body bytes, [size != 0: u32 channel 101..103, u32 opaque,
 *               size - 8 bytes of one gzip member, u16 SegmentCheckback, u32 size]
 *
 * A chain of segments (flags bit 0 = continues the previous one, bit 1 =
 * continued by the next) inflates to records
 * `[owner][channel != 101: u32 Adler-32 of body][u32 size][body][u32 size]`.
 *
 * Editing follows RvtIO's `PartitionStreamEditor` (MIT, copyright (c) 2026
 * mahach666; see THIRD-PARTY-NOTICES.md):
 * - Untouched blocks and untouched chains are copied byte for byte, so loaded
 *   family documents and their signatures survive.
 * - An edited chain is rebuilt in segments of at most 128 KiB of record bodies.
 *   Untouched records keep their bytes; replaced records get new framing and
 *   a new Adler-32.
 * - An edited block gets an empty SignatureMarker, because Revit no longer
 *   signs its bytes.
 * - The result is sealed with the page codec and walked again before it is
 *   returned.
 */

import { gzipSync, inflateSync } from "fflate";

import { readSchema, schemaClassesByName, schemaClassIndex } from "../schema-reader.ts";
import { stripRevitPageChecksums } from "../revit-container.ts";
import { encodePagesPadded, verifyPages } from "./page-codec.ts";

export type PartitionTags = {
  contentMarker: number;
  contentKey: number;
  segmentMarker: number;
  segmentCheckback: number;
  signatureMarker: number;
};

export type PartitionRecord = {
  block: number;
  /** Hex of the 16-byte key of a keyed block, or "" for the project's own map. */
  key: string;
  channel: number;
  owner: bigint;
  body: Uint8Array;
};

export type PartitionRecordEdit = {
  block: number;
  channel: number;
  owner: bigint;
  body: Uint8Array;
};

type Chain = {
  segmentStart: number;
  segmentEnd: number;
  channel: number;
  upperFlags: number;
  firstOpaque: number;
  inflated: Uint8Array;
};

type Block = {
  start: number;
  headerEnd: number;
  emptySegmentStart: number;
  end: number;
  key: string;
  chains: Chain[];
};

type Framed = { body: Uint8Array; blocks: Block[]; terminal: { start: number; end: number }; records: PartitionRecord[] };

export const MAX_SEGMENT_BODY_BYTES = 131_072;
const RVT_GZIP_HEADER = [0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x0b];

export class PartitionFramingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PartitionFramingError";
  }
}

function check(condition: boolean, what: string): asserts condition {
  if (!condition) throw new PartitionFramingError(`Partition framing failed: ${what}.`);
}

/** The framing marker classes of a release, from its inflated `Formats/Latest`. */
export function partitionTagsFromSchema(schemaBytes: Uint8Array): PartitionTags {
  const result = readSchema(schemaBytes);
  if (!result.ok) throw new PartitionFramingError(`Formats/Latest could not be read: ${result.error}.`);
  const byName = schemaClassesByName(result.schema);
  const id = (name: string): number => {
    const index = schemaClassIndex(byName, name);
    if (index < 0 || index > 0xffff) throw new PartitionFramingError(`Formats/Latest lacks the framing class ${name}.`);
    return index;
  };
  return {
    contentMarker: id("ContentMarker"),
    contentKey: id("ContentKey"),
    segmentMarker: id("SegmentMarker"),
    segmentCheckback: id("SegmentCheckback"),
    signatureMarker: id("SignatureMarker"),
  };
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) crc = CRC_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 3800);
    for (; i < end; i += 1) {
      a += bytes[i]!;
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

class Cursor {
  offset = 0;
  readonly bytes: Uint8Array;
  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }
  private need(count: number): void {
    if (this.offset + count > this.bytes.length) throw new PartitionFramingError("Partition framing failed: stream ends early.");
  }
  u16(): number {
    this.need(2);
    const value = this.bytes[this.offset]! | (this.bytes[this.offset + 1]! << 8);
    this.offset += 2;
    return value;
  }
  u32(): number {
    this.need(4);
    const b = this.bytes;
    const at = this.offset;
    this.offset += 4;
    return (b[at]! | (b[at + 1]! << 8) | (b[at + 2]! << 16) | (b[at + 3]! << 24)) >>> 0;
  }
  owner(width: number): bigint {
    const low = BigInt(this.u32());
    return width === 8 ? low | (BigInt(this.u32()) << 32n) : low;
  }
  take(count: number): Uint8Array {
    this.need(count);
    const out = this.bytes.subarray(this.offset, this.offset + count);
    this.offset += count;
    return out;
  }
}

function inflateMember(member: Uint8Array): Uint8Array {
  check(member.length >= 18 && member[0] === 0x1f && member[1] === 0x8b && member[2] === 8, "gzip-header");
  check((member[3]! & 0xe0) === 0 && member[3] === 0, "gzip-flags");
  const data = inflateSync(member.subarray(10, member.length - 8));
  const tail = member.length - 8;
  const crc = (member[tail]! | (member[tail + 1]! << 8) | (member[tail + 2]! << 16) | (member[tail + 3]! << 24)) >>> 0;
  const size = (member[tail + 4]! | (member[tail + 5]! << 8) | (member[tail + 6]! << 16) | (member[tail + 7]! << 24)) >>> 0;
  check(size === data.length >>> 0 && crc === crc32(data), "gzip-trailer");
  return data;
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (value) => value.toString(16).padStart(2, "0").toUpperCase()).join("");
}

/**
 * Walks a stored partition stream and returns its records in file order. Every
 * length, count, CRC, Adler-32 (channels 102 and 103) and the owner census of
 * each block is checked; any violation throws {@link PartitionFramingError}.
 */
export function readPartition(stored: Uint8Array, tags: PartitionTags, idWidth: 4 | 8): PartitionRecord[] {
  return frame(stored, tags, idWidth).records;
}

const framedStreams = new WeakMap<Uint8Array, { tags: PartitionTags; idWidth: number; framed: Framed }>();

/** The framing of a stored stream; a buffer framed again with the same tags (the stream of an open file) is walked once. */
function frame(stored: Uint8Array, tags: PartitionTags, idWidth: 4 | 8): Framed {
  const cached = framedStreams.get(stored);
  if (cached && cached.idWidth === idWidth && JSON.stringify(cached.tags) === JSON.stringify(tags)) return cached.framed;
  const framed = frameStream(stored, tags, idWidth);
  framedStreams.set(stored, { tags, idWidth, framed });
  return framed;
}

function frameStream(stored: Uint8Array, tags: PartitionTags, idWidth: 4 | 8): Framed {
  const pages = verifyPages(stored);
  if (pages.status === "bad-page" || pages.status === "bad-tail") {
    throw new PartitionFramingError(`Partition stream fails page parity at page ${pages.page} (${pages.status}).`);
  }
  const body = stripRevitPageChecksums(stored);
  const input = new Cursor(body);
  check(input.u32() === 9 && input.u32() === 0, "format");
  const terminator = idWidth === 8 ? 0xffffffffffffffffn : 0xffffffffn;
  const blocks: Block[] = [];
  const records: PartitionRecord[] = [];
  const keys = new Set<string>();
  for (;;) {
    const start = input.offset;
    check(input.u16() === tags.contentMarker, "content-marker");
    const pointer = input.u32();
    check(pointer === 0 || pointer === 0xffffffff, "content-key-pointer");
    if (pointer !== 0) check(input.u16() === tags.contentKey, "content-key-class");
    const expectedOwners = input.u32();
    const key = pointer === 0 ? "" : hex(input.take(16));
    if (expectedOwners === 0xffffffff) {
      check(pointer === 0 && blocks.length > 0, "terminal-marker");
      return { body, blocks, terminal: { start, end: input.offset }, records };
    }
    check((blocks.length !== 0 || pointer === 0) && !keys.has(key), "map-key");
    keys.add(key);
    const headerEnd = input.offset;
    const owners = [new Set<bigint>(), new Set<bigint>(), new Set<bigint>()];
    const chains: Chain[] = [];
    let open: { start: number; channel: number; upperFlags: number; firstOpaque: number; parts: Uint8Array[]; count: number; size: number } | null = null;
    let emptySegmentStart: number;
    for (;;) {
      const segmentStart = input.offset;
      check(input.u16() === tags.segmentMarker, "segment-marker");
      const flags = input.u32();
      const count = input.u32();
      const size = input.u32();
      const bodyBytes = input.u32();
      if (size === 0) {
        check(flags === 0 && count === 0 && bodyBytes === 0 && open === null, "empty-segment");
        emptySegmentStart = segmentStart;
        break;
      }
      check(size >= 8 && size <= 0x7fffffff, "segment-length");
      const channel = input.u32();
      const opaque = input.u32();
      check(channel >= 101 && channel <= 103, "segment-index");
      const inflated = inflateMember(input.take(size - 8));
      check(input.u16() === tags.segmentCheckback && input.u32() === size, "segment-checkback");
      const mode = flags & 3;
      if (mode === 0 || mode === 2) {
        check(open === null, "chain-start");
        open = { start: segmentStart, channel, upperFlags: (flags & ~3) >>> 0, firstOpaque: opaque, parts: [], count: 0, size: 0 };
      } else {
        check(open !== null && open.channel === channel, "chain-continuation");
      }
      open!.parts.push(inflated);
      open!.count += count;
      open!.size += bodyBytes;
      if (mode === 2 || mode === 3) continue;

      const chain = open!;
      open = null;
      const total = chain.parts.reduce((sum, part) => sum + part.length, 0);
      const joined = chain.parts.length === 1 ? chain.parts[0]! : new Uint8Array(total);
      if (chain.parts.length > 1) {
        let at = 0;
        for (const part of chain.parts) {
          joined.set(part, at);
          at += part.length;
        }
      }
      const items = new Cursor(joined);
      let actualCount = 0;
      let actualSize = 0;
      while (items.offset < joined.length) {
        const owner = items.owner(idWidth);
        const extra = chain.channel !== 101 ? items.u32() : 0;
        const length = items.u32();
        const recordBody = items.take(length);
        check(items.u32() === length, "record-footer");
        actualCount += 1;
        actualSize += length;
        const isTerminator = owner === terminator;
        if (chain.channel !== 101 && !(isTerminator && length === 0)) {
          check(adler32(recordBody) === extra, `record-checksum (block ${blocks.length}, channel ${chain.channel}, owner ${owner})`);
        }
        if (!isTerminator) owners[chain.channel - 101]!.add(owner);
        records.push({ block: blocks.length, key, channel: chain.channel, owner, body: recordBody });
      }
      check(actualCount === chain.count && actualSize === chain.size, "chain-counts");
      chains.push({
        segmentStart: chain.start,
        segmentEnd: input.offset,
        channel: chain.channel,
        upperFlags: chain.upperFlags,
        firstOpaque: chain.firstOpaque,
        inflated: joined,
      });
    }
    const [first, second, third] = owners as [Set<bigint>, Set<bigint>, Set<bigint>];
    check(
      first.size === expectedOwners &&
        first.size === second.size &&
        first.size === third.size &&
        [...first].every((owner) => second.has(owner) && third.has(owner)),
      "owner-census",
    );
    check(input.u16() === tags.signatureMarker, "signature-marker");
    input.take(input.u32());
    input.take(2 * input.u32());
    blocks.push({ start, headerEnd, emptySegmentStart: emptySegmentStart!, end: input.offset, key, chains });
  }
}

class Output {
  private parts: Uint8Array[] = [];
  length = 0;
  push(bytes: Uint8Array): void {
    this.parts.push(bytes);
    this.length += bytes.length;
  }
  words(...values: Array<[number, 2 | 4]>): void {
    const out = new Uint8Array(values.reduce((sum, [, width]) => sum + width, 0));
    let at = 0;
    for (const [value, width] of values) {
      for (let i = 0; i < width; i += 1) out[at + i] = (value >>> (8 * i)) & 0xff;
      at += width;
    }
    this.push(out);
  }
  join(): Uint8Array {
    const out = new Uint8Array(this.length);
    let at = 0;
    for (const part of this.parts) {
      out.set(part, at);
      at += part.length;
    }
    return out;
  }
}

/** The single gzip member a segment holds, with Revit's header (no name, no time, OS byte 0x0B). */
export function rvtGzipMember(data: Uint8Array): Uint8Array {
  const member = gzipSync(data, { level: 9, mtime: 0 });
  member.set(RVT_GZIP_HEADER, 0);
  return member;
}

function writeSegment(
  output: Output,
  tags: PartitionTags,
  flags: number,
  recordCount: number,
  bodyBytes: number,
  channel: number,
  opaque: number,
  inflated: Uint8Array,
): void {
  const member = rvtGzipMember(inflated);
  const size = member.length + 8;
  output.words([tags.segmentMarker, 2], [flags >>> 0, 4], [recordCount, 4], [size, 4], [bodyBytes, 4], [channel, 4], [opaque, 4]);
  output.push(member);
  output.words([tags.segmentCheckback, 2], [size, 4]);
}

function recordHeader(idWidth: 4 | 8, channel: number, owner: bigint, body: Uint8Array): Uint8Array {
  const header = new Uint8Array(idWidth + (channel !== 101 ? 4 : 0) + 4);
  const view = new DataView(header.buffer);
  if (idWidth === 8) view.setBigUint64(0, owner, true);
  else view.setUint32(0, Number(owner), true);
  let at = idWidth;
  if (channel !== 101) {
    view.setUint32(at, adler32(body), true);
    at += 4;
  }
  view.setUint32(at, body.length, true);
  return header;
}

function writeEditedChain(
  output: Output,
  chain: Chain,
  tags: PartitionTags,
  idWidth: 4 | 8,
  replacement: (owner: bigint) => Uint8Array | undefined,
  removed: (owner: bigint) => boolean = () => false,
): void {
  let batch = new Output();
  let batchCount = 0;
  let batchBodyBytes = 0;
  const flush = (): void => {
    if (batchCount === 0) return;
    writeSegment(output, tags, chain.upperFlags, batchCount, batchBodyBytes, chain.channel, chain.firstOpaque, batch.join());
    batch = new Output();
    batchCount = 0;
    batchBodyBytes = 0;
  };
  const writeSplit = (header: Uint8Array, body: Uint8Array): void => {
    const first = new Uint8Array(header.length + MAX_SEGMENT_BODY_BYTES);
    first.set(header);
    first.set(body.subarray(0, MAX_SEGMENT_BODY_BYTES), header.length);
    writeSegment(output, tags, chain.upperFlags | 2, 1, MAX_SEGMENT_BODY_BYTES, chain.channel, chain.firstOpaque, first);
    let offset = MAX_SEGMENT_BODY_BYTES;
    for (; body.length - offset > MAX_SEGMENT_BODY_BYTES; offset += MAX_SEGMENT_BODY_BYTES) {
      writeSegment(output, tags, chain.upperFlags | 3, 0, MAX_SEGMENT_BODY_BYTES, chain.channel, chain.firstOpaque,
        body.subarray(offset, offset + MAX_SEGMENT_BODY_BYTES));
    }
    const remaining = body.length - offset;
    const last = new Uint8Array(remaining + 4);
    last.set(body.subarray(offset));
    new DataView(last.buffer).setUint32(remaining, body.length, true);
    writeSegment(output, tags, chain.upperFlags | 1, 0, remaining, chain.channel, chain.firstOpaque, last);
  };

  const items = new Cursor(chain.inflated);
  while (items.offset < chain.inflated.length) {
    const itemStart = items.offset;
    const owner = items.owner(idWidth);
    if (chain.channel !== 101) items.u32();
    const length = items.u32();
    const bodyStart = items.offset;
    const storedBody = items.take(length);
    items.u32();
    if (removed(owner)) continue;
    const newBody = replacement(owner);
    const header = newBody ? recordHeader(idWidth, chain.channel, owner, newBody) : chain.inflated.subarray(itemStart, bodyStart);
    const body = newBody ?? storedBody;
    if (body.length > MAX_SEGMENT_BODY_BYTES) {
      flush();
      writeSplit(header, body);
      continue;
    }
    const itemLength = header.length + body.length + 4;
    if (batchCount > 0 && batch.length + itemLength > MAX_SEGMENT_BODY_BYTES) flush();
    batch.push(header);
    batch.push(body);
    batch.push(header.subarray(header.length - 4));
    batchCount += 1;
    batchBodyBytes += body.length;
  }
  flush();
}

function editKey(block: number, channel: number, owner: bigint): string {
  return `${block}:${channel}:${owner}`;
}

/** A new project element (block 0) with its records for channels 101, 102 and 103 (RvtIO's `PartitionOwnerAddition`). */
export type PartitionOwnerAddition = { owner: bigint; bodies: readonly Uint8Array[] };

/** Project owners (block 0) to add or remove with their three records (RvtIO's `PartitionStreamEditor.Apply` additions and removals). */
export type PartitionOwnerChanges = { additions?: readonly PartitionOwnerAddition[]; removals?: ReadonlySet<bigint> };

/**
 * The stored partition stream with the bodies of the named records replaced.
 * Each edit must name exactly one existing record (block, channel, owner) of
 * the stream; the output is walked again and must hold the same records in
 * the same order, with only the edited bodies changed.
 *
 * `owners` adds project owners (appended before the terminator of each
 * channel's last chain of block 0) or removes them (all three records), and
 * rewrites block 0's owner count, as RvtIO's `PartitionStreamEditor` does.
 */
export function editPartition(
  stored: Uint8Array,
  tags: PartitionTags,
  idWidth: 4 | 8,
  edits: readonly PartitionRecordEdit[],
  owners: PartitionOwnerChanges = {},
): Uint8Array {
  const framed = frame(stored, tags, idWidth);
  const terminator = idWidth === 8 ? 0xffffffffffffffffn : 0xffffffffn;
  const editMap = new Map<string, Uint8Array>();
  for (const edit of edits) {
    if (edit.channel < 101 || edit.channel > 103 || edit.owner === terminator || edit.owner < 0n) {
      throw new PartitionFramingError(`Invalid record target ${edit.block}:${edit.channel}:${edit.owner}.`);
    }
    const key = editKey(edit.block, edit.channel, edit.owner);
    if (editMap.has(key)) throw new PartitionFramingError(`Record ${key} is edited twice.`);
    const matches = framed.records.filter(
      (record) => record.block === edit.block && record.channel === edit.channel && record.owner === edit.owner,
    ).length;
    if (matches !== 1) throw new PartitionFramingError(`Record ${key} occurs ${matches} times in the stream.`);
    editMap.set(key, edit.body);
  }
  const additions = owners.additions ?? [];
  const removals = owners.removals ?? new Set<bigint>();
  if (!editMap.size && !additions.length && !removals.size) return stored.slice();
  const local = framed.records.filter((record) => record.block === 0);
  if (removals.size) {
    const removable = [...removals].every((owner) =>
      local.filter((record) => record.owner === owner).map((record) => record.channel).sort().join() === "101,102,103");
    if (removals.has(terminator) || !removable || [...removals].some((owner) => [101, 102, 103].some((c) => editMap.has(editKey(0, c, owner))))) {
      throw new PartitionFramingError("Removing a project owner requires exactly one record in each channel and no replacement edit.");
    }
  }
  const newRecords = new Map<string, Uint8Array>();
  if (additions.length) {
    for (const channel of [101, 102, 103]) {
      const records = local.filter((record) => record.channel === channel);
      if (records.slice(0, -1).some((record) => record.owner === terminator)) {
        throw new PartitionFramingError("A project channel has records after its terminator.");
      }
    }
    const known = new Set(local.map((record) => record.owner));
    for (const addition of additions) {
      if (addition.owner === 0n || addition.owner >= terminator || known.has(addition.owner) || addition.bodies.length !== 3 ||
        addition.bodies.some((bytes) => bytes.length < 2)) {
        throw new PartitionFramingError("An added project owner requires a distinct ID and three tagged records.");
      }
      known.add(addition.owner);
      for (let channel = 101; channel <= 103; channel += 1) newRecords.set(editKey(0, channel, addition.owner), addition.bodies[channel - 101]!);
    }
  }
  const changesOwners = additions.length > 0 || removals.size > 0;
  const isRemoved = (owner: bigint) => removals.has(owner);

  const { body } = framed;
  const output = new Output();
  output.push(body.subarray(0, 8));
  const unsignedSignature = new Uint8Array(10);
  unsignedSignature[0] = tags.signatureMarker & 0xff;
  unsignedSignature[1] = tags.signatureMarker >>> 8;
  framed.blocks.forEach((block, index) => {
    const edited = (index === 0 && changesOwners) || block.chains.some((chain) =>
      [...editMap.keys()].some((key) => key.startsWith(`${index}:${chain.channel}:`)),
    );
    if (!edited) {
      output.push(body.subarray(block.start, block.end));
      return;
    }
    const appendChains = new Map<number, Chain>();
    const removedHere = index === 0 ? isRemoved : () => false;
    if (index === 0 && changesOwners) {
      if (block.key !== "" || new Set(block.chains.map((chain) => chain.channel)).size !== 3) {
        throw new PartitionFramingError("Changing project owners requires all three channels in the local block.");
      }
      const header = body.slice(block.start, block.headerEnd);
      const view = new DataView(header.buffer);
      const count = view.getUint32(6, true) - removals.size + additions.length;
      if (count < 0 || count > 0xffffffff) throw new RangeError("Arithmetic operation resulted in an overflow.");
      view.setUint32(6, count, true);
      output.push(header);
      if (additions.length) for (const chain of block.chains) appendChains.set(chain.channel, chain);
    } else {
      output.push(body.subarray(block.start, block.headerEnd));
    }
    for (const chain of block.chains) {
      const replacement = (owner: bigint) => editMap.get(editKey(index, chain.channel, owner));
      if (appendChains.get(chain.channel) === chain) {
        writeEditedChain(output, appendOwners(chain, idWidth, terminator, additions), tags, idWidth, replacement, removedHere);
      } else if (!chainHasEdit(chain, idWidth, replacement, removedHere)) {
        output.push(body.subarray(chain.segmentStart, chain.segmentEnd));
      } else {
        writeEditedChain(output, chain, tags, idWidth, replacement, removedHere);
      }
    }
    output.push(body.subarray(block.emptySegmentStart, block.emptySegmentStart + 18));
    output.push(unsignedSignature);
  });
  output.push(body.subarray(framed.terminal.start, framed.terminal.end));
  const encoded = encodePagesPadded(output.join());

  // Verify: same records in the same order (less removed owners, plus the added ones), only the edited bodies changed.
  let after = frame(encoded, tags, idWidth).records;
  const before = framed.records.filter((record) => !(record.block === 0 && removals.has(record.owner)));
  if (newRecords.size) {
    after = after.filter((record) => {
      const key = editKey(record.block, record.channel, record.owner);
      const expected = newRecords.get(key);
      if (!expected) return true;
      newRecords.delete(key);
      if (!sameBytes(record.body, expected)) throw new PartitionFramingError("An added project record differs from its verified body.");
      return false;
    });
    if (newRecords.size) throw new PartitionFramingError("An added project record is missing after rewriting.");
  }
  if (after.length !== before.length) throw new PartitionFramingError("The edited stream holds another number of records.");
  before.forEach((record, i) => {
    const other = after[i]!;
    const want = editMap.get(editKey(record.block, record.channel, record.owner)) ?? record.body;
    if (
      other.block !== record.block ||
      other.channel !== record.channel ||
      other.owner !== record.owner ||
      other.key !== record.key ||
      !sameBytes(other.body, want)
    ) {
      throw new PartitionFramingError(`Record ${i} differs after editing.`);
    }
  });
  return encoded;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let k = 0; k < a.length; k += 1) if (a[k] !== b[k]) return false;
  return true;
}

/** RvtIO's `PartitionStreamEditor.AppendOwners`: the chain with the added owners' records before its terminator. */
function appendOwners(chain: Chain, idWidth: 4 | 8, terminator: bigint, additions: readonly PartitionOwnerAddition[]): Chain {
  const input = chain.inflated;
  const sizeOffset = idWidth + (chain.channel === 101 ? 0 : 4);
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  let at = 0;
  while (at < input.length) {
    const owner = idWidth === 8 ? view.getBigUint64(at, true) : BigInt(view.getUint32(at, true));
    if (owner === terminator) {
      if (input.length - at !== sizeOffset + 8 || view.getUint32(at + sizeOffset, true) !== 0) {
        throw new PartitionFramingError("Unexpected project channel terminator.");
      }
      break;
    }
    at += sizeOffset + view.getUint32(at + sizeOffset, true) + 8;
  }
  const output = new Output();
  output.push(input.subarray(0, at));
  for (const addition of additions) {
    const record = addition.bodies[chain.channel - 101]!;
    const header = recordHeader(idWidth, chain.channel, addition.owner, record);
    output.push(header);
    output.push(record);
    output.push(header.subarray(header.length - 4));
  }
  output.push(input.subarray(at));
  return { ...chain, inflated: output.join() };
}

function chainHasEdit(
  chain: Chain,
  idWidth: 4 | 8,
  replacement: (owner: bigint) => Uint8Array | undefined,
  removed: (owner: bigint) => boolean = () => false,
): boolean {
  const items = new Cursor(chain.inflated);
  while (items.offset < chain.inflated.length) {
    const owner = items.owner(idWidth);
    if (chain.channel !== 101) items.u32();
    const length = items.u32();
    items.take(length + 4);
    if (removed(owner) || replacement(owner)) return true;
  }
  return false;
}
