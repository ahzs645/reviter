/**
 * Page layer of Revit's paged streams (`Partitions/<n>`, `Formats/Latest`,
 * `Global/*`): each full page holds 64,896 payload bytes followed by 353
 * check bytes, and the last page is a shorter code word.
 *
 * Ported from RvtIO `src/RvtIO/Writing/PageCodec.cs` (MIT, copyright (c) 2026
 * mahach666; see THIRD-PARTY-NOTICES.md). The layout, as RvtIO describes it:
 *
 * Read as a little-endian bit string, a page is split into D interleaved
 * lanes: bit k belongs to lane k mod D. Each lane is a Hamming code of 2,047
 * bits with the generator y^11 + y^9 + 1, holding 2,036 data bits and 11
 * parity bits. A full page has D = 255 lanes: its 519,168 payload bits and 12
 * zero bits make the 2,036 data bits of each lane, the 2,805 parity bits come
 * next, then 7 zero bits.
 *
 * Short last pages use the first measured code whose lane capacity holds the
 * content and its reserved bits; at 65 lanes the code can omit low-order
 * zeros. A long last page uses the smallest odd lane count that holds the
 * content and two zero bytes of slack.
 *
 * This port works on 32-bit words instead of RvtIO's 64-bit and SIMD paths;
 * the arithmetic is the same.
 */

import {
  REVIT_PAGE_PAYLOAD_BYTES,
  REVIT_STORED_PAGE_BYTES,
} from "../revit-container.ts";

const LANE_DATA_BITS = 2_036;
const PARITY_BITS_PER_LANE = 11;
const FULL_PAGE_LANES = 255;
const SLACK_BYTES = 2;
const SHORTENED_TAIL_LANES = 65;
const SMALLEST_VERIFIED_TAIL_SIZE = 82;

/** `[parityBits, tap, maxLanes, reservedBits]`, generator y^parityBits + y^tap + 1. */
const SHORT_TAIL_CODES: ReadonlyArray<readonly [number, number, number, number]> = [
  [4, 3, 77, 4],
  [5, 3, 79, 4],
  [6, 5, 77, 4],
  [7, 6, 85, 5],
  [9, 5, 81, 7],
  [11, 9, 65, 9],
];

/** Shortest last-page content written with the measured short-page codes. */
export const PAGE_MIN_TAIL_LENGTH = 44;
/** Longest last page written: a full page minus one byte. */
export const PAGE_MAX_TAIL_LENGTH = REVIT_PAGE_PAYLOAD_BYTES - 1;

export type PageCheckStatus = "valid" | "bad-page" | "bad-tail" | "unsupported-tail";

/** For `valid`, `page` is the number of full pages; otherwise the first bad page (the last page for a tail). */
export type PageCheck = { status: PageCheckStatus; page: number };

type Layout = { lanes: number; codeBits: number; parityBits: number; tap: number };

function tailLength(contentLength: number): number {
  return contentLength === 0 ? 0 : ((contentLength - 1) % REVIT_PAGE_PAYLOAD_BYTES) + 1;
}

/** Number of zero bytes to append so that {@link encodePages} accepts content of this length. */
export function pagePadding(contentLength: number): number {
  const tail = tailLength(contentLength);
  if (tail < PAGE_MIN_TAIL_LENGTH) return PAGE_MIN_TAIL_LENGTH - tail;
  return tail > PAGE_MAX_TAIL_LENGTH ? PAGE_MIN_TAIL_LENGTH : 0;
}

function tailLayout(length: number): Layout {
  for (const [parityBits, tap, maxLanes, reservedBits] of SHORT_TAIL_CODES) {
    const fullCodeBits = (1 << parityBits) - 1;
    const capacity = fullCodeBits - parityBits;
    const dataBits = length * 8 + reservedBits;
    if (dataBits > maxLanes * capacity) continue;
    if (dataBits <= SHORTENED_TAIL_LANES * capacity) {
      return {
        lanes: SHORTENED_TAIL_LANES,
        codeBits: Math.ceil(dataBits / SHORTENED_TAIL_LANES) + parityBits,
        parityBits,
        tap,
      };
    }
    return { lanes: Math.ceil(dataBits / capacity) | 1, codeBits: fullCodeBits, parityBits, tap };
  }
  const lanes = Math.ceil((8 * (length + SLACK_BYTES)) / LANE_DATA_BITS) | 1;
  return { lanes, codeBits: LANE_DATA_BITS + PARITY_BITS_PER_LANE, parityBits: PARITY_BITS_PER_LANE, tap: 9 };
}

const FULL_PAGE: Layout = {
  lanes: FULL_PAGE_LANES,
  codeBits: LANE_DATA_BITS + PARITY_BITS_PER_LANE,
  parityBits: PARITY_BITS_PER_LANE,
  tap: 9,
};

function storedBytes(layout: Layout): number {
  return Math.ceil((layout.lanes * layout.codeBits) / 8);
}

/**
 * Stored bytes of `content` as a paged stream: full pages with their check
 * bytes, then the last page. Throws when the last page would be empty,
 * shorter than {@link PAGE_MIN_TAIL_LENGTH} or exactly a full page; use
 * {@link encodePagesPadded} for arbitrary lengths.
 */
export function encodePages(content: Uint8Array): Uint8Array {
  const tail = tailLength(content.length);
  if (tail < PAGE_MIN_TAIL_LENGTH || tail > PAGE_MAX_TAIL_LENGTH) {
    throw new RangeError(
      `The last page would hold ${tail} bytes; only ${PAGE_MIN_TAIL_LENGTH} to ${PAGE_MAX_TAIL_LENGTH} are written.`,
    );
  }
  const pages = (content.length - tail) / REVIT_PAGE_PAYLOAD_BYTES;
  const layout = tailLayout(tail);
  const stored = new Uint8Array(pages * REVIT_STORED_PAGE_BYTES + storedBytes(layout));
  for (let page = 0; page < pages; page += 1) {
    const block = stored.subarray(page * REVIT_STORED_PAGE_BYTES, (page + 1) * REVIT_STORED_PAGE_BYTES);
    block.set(content.subarray(page * REVIT_PAGE_PAYLOAD_BYTES, (page + 1) * REVIT_PAGE_PAYLOAD_BYTES));
    seal(block, FULL_PAGE);
  }
  const last = stored.subarray(pages * REVIT_STORED_PAGE_BYTES);
  last.set(content.subarray(pages * REVIT_PAGE_PAYLOAD_BYTES));
  seal(last, layout);
  return stored;
}

/** {@link encodePages} of the content followed by {@link pagePadding} zero bytes (ignored after a gzip member). */
export function encodePagesPadded(content: Uint8Array): Uint8Array {
  const padding = pagePadding(content.length);
  if (!padding) return encodePages(content);
  const padded = new Uint8Array(content.length + padding);
  padded.set(content);
  return encodePages(padded);
}

/** The 353 check bytes of one 64,896-byte page payload. */
export function fullPageTrailer(payload: Uint8Array): Uint8Array {
  if (payload.length !== REVIT_PAGE_PAYLOAD_BYTES) {
    throw new RangeError(`A page holds ${REVIT_PAGE_PAYLOAD_BYTES} payload bytes.`);
  }
  const block = new Uint8Array(REVIT_STORED_PAGE_BYTES);
  block.set(payload);
  seal(block, FULL_PAGE);
  return block.slice(REVIT_PAGE_PAYLOAD_BYTES);
}

/** Checks every full page and the last page of a stored stream without correcting anything. */
export function verifyPages(stored: Uint8Array): PageCheck {
  let page = 0;
  let at = 0;
  for (; stored.length - at >= REVIT_STORED_PAGE_BYTES; at += REVIT_STORED_PAGE_BYTES, page += 1) {
    if (!isSealed(stored.subarray(at, at + REVIT_STORED_PAGE_BYTES), FULL_PAGE)) {
      return { status: "bad-page", page };
    }
  }
  const rest = stored.length - at;
  if (rest === 0) return { status: "valid", page };
  const lanes = lanesOfStoredTail(rest);
  if (lanes === 0) return { status: checkShortTail(stored.subarray(at)), page };
  return {
    status: isSealed(stored.subarray(at), { ...FULL_PAGE, lanes }) ? "valid" : "bad-tail",
    page,
  };
}

function lanesOfStoredTail(length: number): number {
  for (let lanes = SHORTENED_TAIL_LANES + 2; lanes < FULL_PAGE_LANES; lanes += 2) {
    if (storedBytes({ ...FULL_PAGE, lanes }) === length) return lanes;
  }
  return 0;
}

function checkShortTail(tail: Uint8Array): PageCheckStatus {
  if (
    tail.length < SMALLEST_VERIFIED_TAIL_SIZE ||
    tail.length >= storedBytes({ ...FULL_PAGE, lanes: SHORTENED_TAIL_LANES + 2 })
  ) {
    return "unsupported-tail";
  }
  const totalBits = tail.length * 8;
  const shortenedCodeBits = Math.floor(totalBits / SHORTENED_TAIL_LANES);
  const fitsShortenedLanes = totalBits % SHORTENED_TAIL_LANES <= 7;
  let status: PageCheckStatus = "unsupported-tail";
  // A stored length can fit several layouts: check them all rather than infer Revit's choice.
  for (const [parityBits, tap] of SHORT_TAIL_CODES) {
    const fullCodeBits = (1 << parityBits) - 1;
    const fullLanes = Math.floor(totalBits / fullCodeBits);
    if (
      fullLanes >= SHORTENED_TAIL_LANES &&
      fullLanes <= FULL_PAGE_LANES &&
      (fullLanes & 1) !== 0 &&
      totalBits % fullCodeBits <= 7
    ) {
      if (isSealed(tail, { lanes: fullLanes, codeBits: fullCodeBits, parityBits, tap })) return "valid";
      status = "bad-tail";
    }
    if (!fitsShortenedLanes || shortenedCodeBits <= parityBits || shortenedCodeBits >= fullCodeBits) continue;
    if (isSealed(tail, { lanes: SHORTENED_TAIL_LANES, codeBits: shortenedCodeBits, parityBits, tap })) {
      return "valid";
    }
    status = "bad-tail";
  }
  return status;
}

function isSealed(block: Uint8Array, layout: Layout): boolean {
  if (storedBytes(layout) !== block.length) return false;
  const copy = block.slice();
  seal(copy, layout);
  for (let i = 0; i < copy.length; i += 1) if (copy[i] !== block[i]) return false;
  return true;
}

/** Clears the bits after the data, then writes the parity planes and zero padding. */
function seal(block: Uint8Array, { lanes, codeBits, parityBits, tap }: Layout): void {
  const dataBits = lanes * (codeBits - parityBits);
  let wholeBytes = dataBits >>> 3;
  const extraBits = dataBits & 7;
  if (extraBits !== 0) {
    block[wholeBytes] &= (1 << extraBits) - 1;
    wholeBytes += 1;
  }
  block.fill(0, wholeBytes);

  const words = (lanes + 31) >>> 5;
  const planes = new Uint32Array(parityBits * words);
  const head = calculateParity(block, lanes, codeBits, parityBits, tap, planes, words);
  for (let plane = 0; plane < parityBits; plane += 1) {
    const slot = (head + plane) % parityBits;
    for (let w = 0; w < words; w += 1) {
      let bits = planes[slot * words + w]!;
      while (bits !== 0) {
        const low = bits & -bits;
        const bit = dataBits + lanes * plane + 32 * w + (31 - Math.clz32(low));
        block[bit >>> 3] |= 1 << (bit & 7);
        bits = (bits ^ low) >>> 0;
      }
    }
  }
}

/** Divides the interleaved lane polynomials together; after the data, rolls in the omitted zeros and the parity degree. */
function calculateParity(
  block: Uint8Array,
  lanes: number,
  codeBits: number,
  parityBits: number,
  tap: number,
  planes: Uint32Array,
  words: number,
): number {
  const dataBitsPerLane = codeBits - parityBits;
  const fullCodeBits = (1 << parityBits) - 1;
  const lastBits = lanes & 31;
  const lastMask = lastBits === 0 ? 0xffffffff : ((1 << lastBits) - 1) >>> 0;
  planes.fill(0);
  let head = 0;
  for (let step = 0; step < fullCodeBits; step += 1) {
    const slot = (head + parityBits - 1) % parityBits;
    const carry = slot * words;
    const tapped = ((slot + tap) % parityBits) * words;
    for (let w = 0; w < words; w += 1) planes[tapped + w] ^= planes[carry + w]!;
    if (step < dataBitsPerLane) {
      const offset = lanes * (dataBitsPerLane - 1 - step);
      for (let w = 0; w < words; w += 1) planes[carry + w] ^= read32(block, offset + 32 * w);
      planes[carry + words - 1] &= lastMask;
    }
    head = slot;
  }
  return head;
}

/** The 32 bits starting at this bit offset (bit i of byte j has index 8j + i); bits past the end read as zero. */
function read32(bytes: Uint8Array, bitOffset: number): number {
  const index = bitOffset >>> 3;
  const shift = bitOffset & 7;
  const b0 = bytes[index] ?? 0;
  const b1 = bytes[index + 1] ?? 0;
  const b2 = bytes[index + 2] ?? 0;
  const b3 = bytes[index + 3] ?? 0;
  const low = (b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0;
  if (shift === 0) return low;
  const next = bytes[index + 4] ?? 0;
  return ((low >>> shift) | (next << (32 - shift))) >>> 0;
}
