/**
 * Re-encoding of single-member paged streams (`Formats/*`, `Global/*`). Ports
 * `src/RvtIO/Writing/PagedStreamCodec.cs` (MIT, copyright (c) 2026 mahach666;
 * see THIRD-PARTY-NOTICES.md): keep the stream's 0- or 8-byte prefix, write one
 * gzip member, seal the page trailers, and verify parity and the round trip.
 */

import { encodePagesPadded, verifyPages } from "../page-codec.ts";
import { writeGzipMember } from "./gzip-member.ts";
import { decompressPagedGzip, PREFIX_LENGTH, removeSegments } from "./paged-gzip-stream.ts";

export class InvalidDataError extends Error {}

export function readPrefix(storedStream: Uint8Array): Uint8Array {
  const pageCheck = verifyPages(storedStream);
  if (pageCheck.status === "bad-page" || pageCheck.status === "bad-tail") {
    throw new InvalidDataError(`The stored paged stream fails page parity at page ${pageCheck.page} (${pageCheck.status}).`);
  }
  const body = removeSegments(storedStream) ?? removeSegments(storedStream, true);
  if (body === null || decompressPagedGzip(storedStream) === null) {
    throw new InvalidDataError("The stored paged stream cannot be decompressed.");
  }
  if (isGzipMagic(body, 0)) return new Uint8Array(0);
  if (isGzipMagic(body, PREFIX_LENGTH)) return body.slice(0, PREFIX_LENGTH);
  throw new InvalidDataError("The stored paged stream has no gzip header at offset 0 or 8.");
}

export function reencode(originalStoredStream: Uint8Array, uncompressedPayload: Uint8Array): Uint8Array {
  return encode(readPrefix(originalStoredStream), uncompressedPayload);
}

export function encode(prefix: Uint8Array, uncompressedPayload: Uint8Array): Uint8Array {
  if (prefix.length !== 0 && prefix.length !== PREFIX_LENGTH) throw new Error(`A paged stream prefix must be 0 or ${PREFIX_LENGTH} bytes.`);
  const member = writeGzipMember(uncompressedPayload);
  const content = new Uint8Array(prefix.length + member.length);
  content.set(prefix);
  content.set(member, prefix.length);
  const encoded = encodePagesPadded(content);
  const check = verifyPages(encoded);
  if (check.status !== "valid") throw new InvalidDataError(`Encoded paged stream failed parity check (${check.status} at page ${check.page}).`);
  if (prefix.some((value, i) => encoded[i] !== value)) throw new InvalidDataError("Encoded paged stream lost its header prefix.");
  const roundTrip = decompressPagedGzip(encoded);
  if (!roundTrip || roundTrip.length !== uncompressedPayload.length || roundTrip.some((value, i) => value !== uncompressedPayload[i])) {
    throw new InvalidDataError("Encoded paged stream did not round-trip to the expected payload.");
  }
  return encoded;
}

function isGzipMagic(data: Uint8Array, offset: number): boolean {
  return data.length >= offset + 18 && data[offset] === 0x1f && data[offset + 1] === 0x8b && data[offset + 2] === 0x08;
}
