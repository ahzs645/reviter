/**
 * A read-only view of a compound file, standing in for the OpenMcdf
 * `RootStorage` that RvtIO's writers read (MIT, copyright (c) 2026 mahach666;
 * see THIRD-PARTY-NOTICES.md).
 */

import { readCfbLayout, readCfbStream, type CfbLayout } from "../cfb-patch.ts";

export class RvtRoot {
  readonly file: Uint8Array;
  readonly layout: CfbLayout;
  private readonly streams = new Map<string, string>();
  private readonly cache = new Map<string, Uint8Array>();

  constructor(file: Uint8Array) {
    this.file = file;
    this.layout = readCfbLayout(file);
    for (const entry of this.layout.entries) {
      if (entry.kind === "stream" && !this.streams.has(entry.path.toUpperCase())) this.streams.set(entry.path.toUpperCase(), entry.path);
    }
  }

  /** The stored path of a stream, compared without regard to case (as OpenMcdf does), or null. */
  canonicalPath(path: string): string | null {
    return this.streams.get(path.toUpperCase()) ?? null;
  }

  /** The stored bytes of a stream, or null when it is missing. */
  tryOpenStream(path: string): Uint8Array | null {
    const canonical = this.canonicalPath(path);
    if (canonical === null) return null;
    let bytes = this.cache.get(canonical);
    if (!bytes) {
      bytes = readCfbStream(this.file, canonical, this.layout);
      this.cache.set(canonical, bytes);
    }
    return bytes;
  }

  /** Every stream path, in directory order. */
  streamPaths(): string[] {
    return [...this.streams.values()];
  }

  /** The numbers of the `Partitions/<n>` streams, in the order a storage lists its entries (by name length, then name). */
  partitionNumbers(): number[] {
    return this.streamPaths()
      .map((path) => /^Partitions\/(\d+)$/i.exec(path)?.[1])
      .filter((name): name is string => name !== undefined && Number.isSafeInteger(Number(name)) && Number(name) <= 0x7fffffff)
      .sort((a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0))
      .map(Number);
  }
}
