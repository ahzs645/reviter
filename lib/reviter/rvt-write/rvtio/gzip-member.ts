/**
 * The single gzip member of a `Formats/*` or `Global/*` stream. Ports
 * `src/RvtIO/Writing/GzipMember.cs` (MIT, copyright (c) 2026 mahach666; see
 * THIRD-PARTY-NOTICES.md): Revit's 10 header bytes (no name, no time, OS byte
 * 0x0B), raw deflate data, CRC-32 and length. As in RvtIO, the deflate bytes
 * depend on the encoder; only the inflated data is compared.
 */

import { gzipSync } from "fflate";

export const GZIP_HEADER_LENGTH = 10;
const HEADER = [0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x0b];
const EMPTY_DEFLATE = [0x03, 0x00];

export function writeGzipMember(data: Uint8Array): Uint8Array {
  if (data.length === 0) {
    const empty = new Uint8Array(GZIP_HEADER_LENGTH + EMPTY_DEFLATE.length + 8);
    empty.set(HEADER, 0);
    empty.set(EMPTY_DEFLATE, GZIP_HEADER_LENGTH);
    return empty;
  }
  const member = gzipSync(data, { level: 9, mtime: 0 });
  member.set(HEADER, 0);
  return member;
}
