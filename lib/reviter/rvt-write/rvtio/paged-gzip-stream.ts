/**
 * Exact decoder of the single gzip member streams of the Global and Formats
 * storages. Ports `src/RvtIO/Parsing/PagedGzipStream.cs` (MIT, copyright (c)
 * 2026 mahach666; see THIRD-PARTY-NOTICES.md): one gzip member after an 8-byte
 * prefix (Global streams) or at the start (Formats/Latest); a 353-byte page
 * segment after every 64,896 bytes; the result only when the CRC-32 and length
 * trailer that follows the deflate data match.
 *
 * Difference: fflate does not report how many input bytes the deflate data
 * used, so the trailer is taken as the first 8 bytes behind the deflate start
 * that hold the CRC-32 and length of the inflated data.
 */

import { inflateSync } from "fflate";

import { crc32 } from "../partition-stream.ts";
import type { RvtRoot } from "./root.ts";

export const PAGE_DATA_LENGTH = 64_896;
export const SEGMENT_LENGTH = 353;
export const PAGE_STRIDE = PAGE_DATA_LENGTH + SEGMENT_LENGTH;
export const PREFIX_LENGTH = 8;

const inflated = new WeakMap<RvtRoot, Map<string, Uint8Array | null>>();

/** The inflated stream, or null; each stream of a file is inflated once (the caller gets its own copy). */
export function readPagedGzipStream(root: RvtRoot, storageName: string, streamName: string): Uint8Array | null {
  let cache = inflated.get(root);
  if (!cache) inflated.set(root, (cache = new Map()));
  const path = `${storageName}/${streamName}`.toUpperCase();
  if (!cache.has(path)) {
    const raw = root.tryOpenStream(`${storageName}/${streamName}`);
    cache.set(path, raw ? decompressPagedGzip(raw) : null);
  }
  return cache.get(path)?.slice() ?? null;
}

export function decompressPagedGzip(raw: Uint8Array): Uint8Array | null {
  const body = removeSegments(raw) ?? removeSegments(raw, true);
  if (body === null) return null;
  const start = isGzipHeader(body, 0) ? 0 : isGzipHeader(body, PREFIX_LENGTH) ? PREFIX_LENGTH : -1;
  if (start < 0) return null;
  return inflateMember(body, start);
}

export function inflateMember(body: Uint8Array, start: number): Uint8Array | null {
  if (start < 0 || start > body.length - 18 || !isGzipHeader(body, start)) return null;
  const deflateStart = headerEnd(body, start);
  if (deflateStart < 0) return null;
  let decoded: Uint8Array;
  try {
    decoded = inflateSync(body.subarray(deflateStart));
  } catch {
    return null;
  }
  const crc = crc32(decoded);
  const length = decoded.length >>> 0;
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  for (let at = deflateStart + 2; at + 8 <= body.length; at += 1) {
    if (view.getUint32(at, true) === crc && view.getUint32(at + 4, true) === length) return decoded;
  }
  return null;
}

function headerEnd(data: Uint8Array, start: number): number {
  const flags = data[start + 3]!;
  let at = start + 10;
  if ((flags & 0xe0) !== 0) return -1;
  if ((flags & 4) !== 0) {
    if (at + 2 > data.length) return -1;
    at += 2 + (data[at]! | (data[at + 1]! << 8));
  }
  for (const bit of [8, 16]) {
    if ((flags & bit) === 0) continue;
    while (at < data.length && data[at] !== 0) at += 1;
    at += 1;
  }
  if ((flags & 2) !== 0) {
    if (at + 2 > data.length) return -1;
    const crc = crc32(data.subarray(start, at));
    if ((data[at]! | (data[at + 1]! << 8)) !== (crc & 0xffff)) return -1;
    at += 2;
  }
  return at <= data.length ? at : -1;
}

export function isGzipHeader(data: Uint8Array, offset: number): boolean {
  return data.length >= offset + 18 && data[offset] === 0x1f && data[offset + 1] === 0x8b && data[offset + 2] === 0x08;
}

export function holdsSegment(raw: Uint8Array, start: number): boolean {
  return start + SEGMENT_LENGTH <= raw.length && raw[start] === 0 && (raw[start + 1]! & 0x0f) === 0;
}

export function removeSegments(raw: Uint8Array, tolerateTail = false): Uint8Array | null {
  const parts: Uint8Array[] = [];
  let source = 0;
  for (let segment = PAGE_DATA_LENGTH; segment < raw.length; segment += PAGE_STRIDE) {
    const start = segment;
    if (!holdsSegment(raw, start)) {
      const remaining = raw.length - start;
      if (tolerateTail && remaining === SEGMENT_LENGTH) {
        parts.push(raw.subarray(source, start));
        return join(parts);
      }
      if (!tolerateTail || source === 0) return null;
      break;
    }
    parts.push(raw.subarray(source, start));
    source = start + SEGMENT_LENGTH;
  }
  parts.push(raw.subarray(source));
  return join(parts);
}

function join(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
