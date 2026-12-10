/**
 * Minimal-change writer for compound files (MS-CFB), the container of RVT
 * and RFA files.
 *
 * `patchCompoundFile` replaces the bytes of named streams and leaves the rest
 * of the file as it was: the header, the directory tree, every storage's
 * CLSID, state bits and timestamps, and every sector of the untouched streams
 * stay at their source offsets with their source bytes. Only the sectors of the
 * replaced streams, the allocation tables that describe them, their directory
 * entries and (for mini streams) the root mini stream change. Sectors and
 * mini sectors freed by a replacement are zeroed, so a replaced value does not
 * survive in unallocated space.
 *
 * Written from the MS-CFB specification; no OpenMcdf code is used.
 */

const FREESECT = 0xffffffff;
const ENDOFCHAIN = 0xfffffffe;
const FATSECT = 0xfffffffd;
const DIFSECT = 0xfffffffc;
const MAXREGSECT = 0xfffffffa;
const NOSTREAM = 0xffffffff;
const HEADER_DIFAT_ENTRIES = 109;
const DIRECTORY_ENTRY_BYTES = 128;
const MINI_SECTOR_BYTES = 64;
const SIGNATURE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

export type CfbEntryKind = "storage" | "stream" | "root";

export type CfbEntry = {
  /** Directory entry index. */
  index: number;
  /** Path below the root, `/` between names, no leading `/` (empty for the root). */
  path: string;
  kind: CfbEntryKind;
  start: number;
  size: number;
  /** The 36 bytes of CLSID, state bits and creation/modified FILETIMEs (directory entry offsets 80..115). */
  metadata: Uint8Array;
};

export type CfbLayout = {
  majorVersion: 3 | 4;
  sectorBytes: number;
  miniCutoff: number;
  fat: number[];
  fatSectors: number[];
  difatSectors: number[];
  miniFat: number[];
  miniFatChain: number[];
  directoryChain: number[];
  rootChain: number[];
  entries: CfbEntry[];
};

export class CfbError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CfbError";
  }
}

function u16(bytes: Uint8Array, at: number): number {
  return bytes[at]! | (bytes[at + 1]! << 8);
}

function u32(bytes: Uint8Array, at: number): number {
  return (bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16) | (bytes[at + 3]! << 24)) >>> 0;
}

function put32(bytes: Uint8Array, at: number, value: number): void {
  bytes[at] = value & 0xff;
  bytes[at + 1] = (value >>> 8) & 0xff;
  bytes[at + 2] = (value >>> 16) & 0xff;
  bytes[at + 3] = (value >>> 24) & 0xff;
}

function sectorOffset(sector: number, sectorBytes: number): number {
  return (sector + 1) * sectorBytes;
}

function chain(table: readonly number[], start: number, what: string, limit: number): number[] {
  const sectors: number[] = [];
  const seen = new Set<number>();
  for (let sector = start; sector !== ENDOFCHAIN; ) {
    if (sector > MAXREGSECT || sector >= table.length) throw new CfbError(`${what} chain points at sector ${sector}.`);
    if (seen.has(sector)) throw new CfbError(`${what} chain loops at sector ${sector}.`);
    if (sectors.length >= limit) throw new CfbError(`${what} chain is longer than its declared size.`);
    seen.add(sector);
    sectors.push(sector);
    sector = table[sector]!;
  }
  return sectors;
}

/** Reads the header, allocation tables and directory of a compound file. */
export function readCfbLayout(file: Uint8Array): CfbLayout {
  if (file.length < 512 || SIGNATURE.some((value, i) => file[i] !== value)) {
    throw new CfbError("Not a compound file.");
  }
  const majorVersion = u16(file, 26);
  const sectorShift = u16(file, 30);
  if (!((majorVersion === 3 && sectorShift === 9) || (majorVersion === 4 && sectorShift === 12))) {
    throw new CfbError(`Unsupported compound file version ${majorVersion} with sector shift ${sectorShift}.`);
  }
  if (u16(file, 32) !== 6) throw new CfbError("Unsupported mini sector size.");
  const sectorBytes = 1 << sectorShift;
  const entriesPerSector = sectorBytes / 4;
  const sectorCount = Math.ceil((file.length - sectorBytes) / sectorBytes);
  const miniCutoff = u32(file, 56);
  if (miniCutoff !== 4096) throw new CfbError(`Unsupported mini stream cutoff ${miniCutoff}.`);

  const numFatSectors = u32(file, 44);
  const fatSectors: number[] = [];
  for (let i = 0; i < HEADER_DIFAT_ENTRIES && fatSectors.length < numFatSectors; i += 1) {
    fatSectors.push(u32(file, 76 + i * 4));
  }
  const difatSectors: number[] = [];
  let difat = u32(file, 68);
  const numDifat = u32(file, 72);
  while (fatSectors.length < numFatSectors) {
    if (difat > MAXREGSECT || difat >= sectorCount || difatSectors.length >= numDifat) {
      throw new CfbError("The DIFAT ends before every FAT sector is listed.");
    }
    difatSectors.push(difat);
    const at = sectorOffset(difat, sectorBytes);
    for (let i = 0; i < entriesPerSector - 1 && fatSectors.length < numFatSectors; i += 1) {
      fatSectors.push(u32(file, at + i * 4));
    }
    difat = u32(file, at + sectorBytes - 4);
  }
  const fat: number[] = [];
  for (const sector of fatSectors) {
    if (sector >= sectorCount) throw new CfbError(`FAT sector ${sector} lies past the end of the file.`);
    const at = sectorOffset(sector, sectorBytes);
    for (let i = 0; i < entriesPerSector; i += 1) fat.push(u32(file, at + i * 4));
  }

  const directoryChain = chain(fat, u32(file, 48), "Directory", sectorCount);
  const directory = new Uint8Array(directoryChain.length * sectorBytes);
  directoryChain.forEach((sector, i) =>
    directory.set(file.subarray(sectorOffset(sector, sectorBytes), sectorOffset(sector + 1, sectorBytes)), i * sectorBytes),
  );
  const entryCount = directory.length / DIRECTORY_ENTRY_BYTES;

  const firstMiniFat = u32(file, 60);
  const miniFatChain = firstMiniFat === ENDOFCHAIN ? [] : chain(fat, firstMiniFat, "Mini FAT", sectorCount);
  const miniFat: number[] = [];
  for (const sector of miniFatChain) {
    const at = sectorOffset(sector, sectorBytes);
    for (let i = 0; i < entriesPerSector; i += 1) miniFat.push(u32(file, at + i * 4));
  }

  const entries: CfbEntry[] = [];
  const visited = new Set<number>();
  const readEntry = (index: number, prefix: string): void => {
    if (index === NOSTREAM) return;
    if (index >= entryCount || visited.has(index)) throw new CfbError(`Directory entry ${index} is out of range or repeated.`);
    visited.add(index);
    const at = index * DIRECTORY_ENTRY_BYTES;
    const type = directory[at + 66];
    const nameBytes = u16(directory, at + 64);
    let name = "";
    for (let i = 0; i + 2 < nameBytes; i += 2) name += String.fromCharCode(u16(directory, at + i));
    readEntry(u32(directory, at + 68), prefix);
    const path = index === 0 ? "" : prefix + name;
    const kind: CfbEntryKind = type === 5 ? "root" : type === 1 ? "storage" : type === 2 ? "stream" : (() => {
      throw new CfbError(`Directory entry ${index} has type ${type}.`);
    })();
    const sizeHigh = majorVersion === 4 ? u32(directory, at + 124) : 0;
    if (sizeHigh !== 0) throw new CfbError(`Stream '${path}' is larger than 4 GiB.`);
    entries.push({
      index,
      path,
      kind,
      start: u32(directory, at + 116),
      size: u32(directory, at + 120),
      metadata: directory.slice(at + 80, at + 116),
    });
    if (kind !== "stream") readEntry(u32(directory, at + 76), index === 0 ? "" : `${path}/`);
    readEntry(u32(directory, at + 72), prefix);
  };
  if (entryCount === 0 || directory[66] !== 5) throw new CfbError("The first directory entry is not the root.");
  readEntry(0, "");
  const root = entries.find((entry) => entry.kind === "root")!;
  const rootChain = root.start === ENDOFCHAIN || root.size === 0 ? [] : chain(fat, root.start, "Mini stream", sectorCount);

  return {
    majorVersion: majorVersion as 3 | 4,
    sectorBytes,
    miniCutoff,
    fat,
    fatSectors,
    difatSectors,
    miniFat,
    miniFatChain,
    directoryChain,
    rootChain,
    entries,
  };
}

function findStream(layout: CfbLayout, path: string): CfbEntry {
  const want = path.replace(/^Root Entry\//i, "").toUpperCase();
  const matches = layout.entries.filter((entry) => entry.path.toUpperCase() === want);
  if (matches.length !== 1 || matches[0]!.kind !== "stream") {
    throw new CfbError(`'${path}' is not a stream of the compound file.`);
  }
  return matches[0]!;
}

/** The bytes of one stream of a compound file. */
export function readCfbStream(file: Uint8Array, path: string, layout: CfbLayout = readCfbLayout(file)): Uint8Array {
  const entry = findStream(layout, path);
  const out = new Uint8Array(entry.size);
  if (entry.size === 0) return out;
  const { sectorBytes } = layout;
  if (entry.size < layout.miniCutoff) {
    const minis = chain(layout.miniFat, entry.start, `Stream '${entry.path}'`, Math.ceil(entry.size / MINI_SECTOR_BYTES));
    minis.forEach((mini, i) => {
      const byte = mini * MINI_SECTOR_BYTES;
      const sector = layout.rootChain[Math.floor(byte / sectorBytes)];
      if (sector === undefined) throw new CfbError(`Stream '${entry.path}' lies past the mini stream.`);
      const at = sectorOffset(sector, sectorBytes) + (byte % sectorBytes);
      const length = Math.min(MINI_SECTOR_BYTES, entry.size - i * MINI_SECTOR_BYTES);
      out.set(file.subarray(at, at + length), i * MINI_SECTOR_BYTES);
    });
  } else {
    const sectors = chain(layout.fat, entry.start, `Stream '${entry.path}'`, Math.ceil(entry.size / sectorBytes));
    if (sectors.length * sectorBytes < entry.size) throw new CfbError(`Stream '${entry.path}' is cut short.`);
    sectors.forEach((sector, i) => {
      const at = sectorOffset(sector, sectorBytes);
      const length = Math.min(sectorBytes, entry.size - i * sectorBytes);
      if (at + length > file.length) throw new CfbError(`Stream '${entry.path}' lies past the end of the file.`);
      out.set(file.subarray(at, at + length), i * sectorBytes);
    });
  }
  return out;
}

type Write = { offset: number; bytes: Uint8Array };

/**
 * A copy of `source` in which each stream named by a key of `replacements`
 * (for example `Partitions/14`; names compare without regard to case) holds
 * the given bytes. Everything else keeps its source bytes and offsets.
 */
export function patchCompoundFile(source: Uint8Array, replacements: ReadonlyMap<string, Uint8Array>): Uint8Array {
  const layout = readCfbLayout(source);
  const { sectorBytes, miniCutoff } = layout;
  const entriesPerSector = sectorBytes / 4;
  const minisPerSector = sectorBytes / MINI_SECTOR_BYTES;
  const fat = layout.fat.slice();
  const miniFat = layout.miniFat.slice();
  const miniFatChain = layout.miniFatChain.slice();
  const rootChain = layout.rootChain.slice();
  const rootEntry = layout.entries.find((entry) => entry.kind === "root")!;
  let rootSize = rootEntry.size;

  const targets: Array<{ entry: CfbEntry; bytes: Uint8Array }> = [];
  const seen = new Set<number>();
  for (const [path, bytes] of replacements) {
    const entry = findStream(layout, path);
    if (seen.has(entry.index)) throw new CfbError(`'${path}' is named twice.`);
    seen.add(entry.index);
    targets.push({ entry, bytes });
  }

  const zeroSectors = new Set<number>();
  const zeroMinis = new Set<number>();
  // Free the old chains first, so the new bytes can reuse them.
  for (const { entry } of targets) {
    if (entry.size === 0) continue;
    if (entry.size < miniCutoff) {
      for (const mini of chain(miniFat, entry.start, `Stream '${entry.path}'`, Math.ceil(entry.size / MINI_SECTOR_BYTES))) {
        miniFat[mini] = FREESECT;
        zeroMinis.add(mini);
      }
    } else {
      for (const sector of chain(fat, entry.start, `Stream '${entry.path}'`, Math.ceil(entry.size / sectorBytes))) {
        fat[sector] = FREESECT;
        zeroSectors.add(sector);
      }
    }
  }

  let fatCursor = 0;
  const allocateSector = (mark: number = ENDOFCHAIN): number => {
    while (fatCursor < fat.length && fat[fatCursor] !== FREESECT) fatCursor += 1;
    if (fatCursor === fat.length) fat.push(FREESECT);
    fat[fatCursor] = mark;
    zeroSectors.delete(fatCursor);
    return fatCursor;
  };
  const linkedSectors = (count: number): number[] => {
    const sectors = Array.from({ length: count }, () => allocateSector());
    sectors.forEach((sector, i) => (fat[sector] = sectors[i + 1] ?? ENDOFCHAIN));
    return sectors;
  };
  const appendToChain = (list: number[], sector: number): void => {
    if (list.length) fat[list[list.length - 1]!] = sector;
    fat[sector] = ENDOFCHAIN;
    list.push(sector);
  };

  let miniCursor = 0;
  const allocateMini = (): number => {
    while (miniCursor < miniFat.length && miniFat[miniCursor] !== FREESECT) miniCursor += 1;
    if (miniCursor === miniFat.length) {
      const sector = allocateSector();
      appendToChain(miniFatChain, sector);
      for (let i = 0; i < entriesPerSector; i += 1) miniFat.push(FREESECT);
    }
    const mini = miniCursor;
    miniFat[mini] = ENDOFCHAIN;
    zeroMinis.delete(mini);
    while (rootChain.length * minisPerSector <= mini) appendToChain(rootChain, allocateSector());
    rootSize = Math.max(rootSize, (mini + 1) * MINI_SECTOR_BYTES);
    return mini;
  };

  const writes: Write[] = [];
  const directoryUpdates: Array<{ index: number; start: number; size: number }> = [];
  for (const { entry, bytes } of targets) {
    if (bytes.length === 0) {
      directoryUpdates.push({ index: entry.index, start: ENDOFCHAIN, size: 0 });
    } else if (bytes.length < miniCutoff) {
      const minis = Array.from({ length: Math.ceil(bytes.length / MINI_SECTOR_BYTES) }, allocateMini);
      minis.forEach((mini, i) => {
        miniFat[mini] = minis[i + 1] ?? ENDOFCHAIN;
        writes.push({ offset: -1 - mini, bytes: bytes.subarray(i * MINI_SECTOR_BYTES, (i + 1) * MINI_SECTOR_BYTES) });
      });
      directoryUpdates.push({ index: entry.index, start: minis[0]!, size: bytes.length });
    } else {
      const sectors = linkedSectors(Math.ceil(bytes.length / sectorBytes));
      sectors.forEach((sector, i) =>
        writes.push({
          offset: sectorOffset(sector, sectorBytes),
          bytes: bytes.subarray(i * sectorBytes, (i + 1) * sectorBytes),
        }),
      );
      directoryUpdates.push({ index: entry.index, start: sectors[0]!, size: bytes.length });
    }
  }

  // Grow the FAT (and the DIFAT) until they describe every sector, themselves included.
  const fatSectors = layout.fatSectors.slice();
  const difatSectors = layout.difatSectors.slice();
  for (;;) {
    const neededFat = Math.ceil(fat.length / entriesPerSector);
    const neededDifat = Math.max(0, Math.ceil((neededFat - HEADER_DIFAT_ENTRIES) / (entriesPerSector - 1)));
    if (fatSectors.length >= neededFat && difatSectors.length >= neededDifat) break;
    if (fatSectors.length < neededFat) fatSectors.push(allocateSector(FATSECT));
    else difatSectors.push(allocateSector(DIFSECT));
  }

  let lastUsed = -1;
  fat.forEach((value, sector) => {
    if (value !== FREESECT) lastUsed = sector;
  });
  const length = Math.max(source.length, sectorOffset(lastUsed + 1, sectorBytes));
  const out = new Uint8Array(length);
  out.set(source);

  const miniOffset = (mini: number): number => {
    const byte = mini * MINI_SECTOR_BYTES;
    return sectorOffset(rootChain[Math.floor(byte / sectorBytes)]!, sectorBytes) + (byte % sectorBytes);
  };
  for (const sector of zeroSectors) {
    const at = sectorOffset(sector, sectorBytes);
    if (at < out.length) out.fill(0, at, Math.min(out.length, at + sectorBytes));
  }
  for (const mini of zeroMinis) {
    const at = miniOffset(mini);
    out.fill(0, at, at + MINI_SECTOR_BYTES);
  }
  for (const write of writes) {
    const at = write.offset < 0 ? miniOffset(-1 - write.offset) : write.offset;
    const span = write.offset < 0 ? MINI_SECTOR_BYTES : sectorBytes;
    out.fill(0, at, at + span);
    out.set(write.bytes, at);
  }

  // Allocation tables.
  fatSectors.forEach((sector, i) => {
    const at = sectorOffset(sector, sectorBytes);
    for (let k = 0; k < entriesPerSector; k += 1) put32(out, at + k * 4, fat[i * entriesPerSector + k] ?? FREESECT);
  });
  for (let i = 0; i < HEADER_DIFAT_ENTRIES; i += 1) put32(out, 76 + i * 4, fatSectors[i] ?? FREESECT);
  difatSectors.forEach((sector, d) => {
    const at = sectorOffset(sector, sectorBytes);
    for (let k = 0; k < entriesPerSector - 1; k += 1) {
      put32(out, at + k * 4, fatSectors[HEADER_DIFAT_ENTRIES + d * (entriesPerSector - 1) + k] ?? FREESECT);
    }
    put32(out, at + sectorBytes - 4, difatSectors[d + 1] ?? ENDOFCHAIN);
  });
  miniFatChain.forEach((sector, i) => {
    const at = sectorOffset(sector, sectorBytes);
    for (let k = 0; k < entriesPerSector; k += 1) put32(out, at + k * 4, miniFat[i * entriesPerSector + k] ?? FREESECT);
  });

  // Header.
  put32(out, 44, fatSectors.length);
  put32(out, 60, miniFatChain[0] ?? ENDOFCHAIN);
  put32(out, 64, miniFatChain.length);
  put32(out, 68, difatSectors[0] ?? ENDOFCHAIN);
  put32(out, 72, difatSectors.length);

  // Directory entries.
  const entryOffset = (index: number): number => {
    const byte = index * DIRECTORY_ENTRY_BYTES;
    return sectorOffset(layout.directoryChain[Math.floor(byte / sectorBytes)]!, sectorBytes) + (byte % sectorBytes);
  };
  if (rootChain.length !== layout.rootChain.length || rootSize !== rootEntry.size) {
    directoryUpdates.push({ index: rootEntry.index, start: rootChain[0] ?? ENDOFCHAIN, size: rootSize });
  }
  for (const { index, start, size } of directoryUpdates) {
    const at = entryOffset(index);
    put32(out, at + 116, start);
    put32(out, at + 120, size);
    put32(out, at + 124, 0);
  }
  return out;
}

/**
 * Checks that `written` holds the same storages and streams as `source`, with
 * the same directory metadata, each stream holding its replacement or its
 * source bytes. Throws {@link CfbError} at the first difference.
 */
export function verifyPatchedCompoundFile(
  source: Uint8Array,
  written: Uint8Array,
  replacements: ReadonlyMap<string, Uint8Array>,
): void {
  const before = readCfbLayout(source);
  const after = readCfbLayout(written);
  const replaced = new Map<string, Uint8Array>();
  for (const [path, bytes] of replacements) replaced.set(path.replace(/^Root Entry\//i, "").toUpperCase(), bytes);
  if (before.entries.length !== after.entries.length) throw new CfbError("The written directory has other entries.");
  const afterByPath = new Map(after.entries.map((entry) => [entry.path, entry]));
  for (const entry of before.entries) {
    const other = afterByPath.get(entry.path);
    if (!other || other.kind !== entry.kind || other.index !== entry.index) {
      throw new CfbError(`'${entry.path}' differs in the written directory.`);
    }
    if (other.metadata.some((value, i) => value !== entry.metadata[i])) {
      throw new CfbError(`'${entry.path}' lost its directory metadata.`);
    }
    if (entry.kind !== "stream") continue;
    const want = replaced.get(entry.path.toUpperCase()) ?? readCfbStream(source, entry.path, before);
    const got = readCfbStream(written, entry.path, after);
    if (got.length !== want.length || got.some((value, i) => value !== want[i])) {
      throw new CfbError(`Stream '${entry.path}' reads other bytes than were written.`);
    }
  }
  if (written.subarray(0, 76).some((value, i) => i < 44 && value !== source[i])) {
    throw new CfbError("The written header changed outside the allocation fields.");
  }
}
