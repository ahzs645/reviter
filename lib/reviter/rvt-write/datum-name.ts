/**
 * Renaming levels, grids and multi-segment grids without Revit.
 *
 * Follows RvtIO's `DatumNameWriter` and `GridAxisReader.ReadChainMemberIds`
 * (MIT, copyright (c) 2026 mahach666; see THIRD-PARTY-NOTICES.md) for the
 * built-in `DATUM_TEXT` parameter. As in RvtIO:
 * - The name is trimmed, must not be empty, and may not hold any of
 *   `{}[]|;<>?`~\:` or a tab, line or page break.
 * - Every `Level`, `Grid` and `GridChain` body of the project walks exactly
 *   from the schema, with `Element.m_id` equal to its owner, and has one
 *   non-empty saved name: `DatumPlane.m_text`, or `GridChain.commonText`.
 * - The name of a grid in a multi-segment grid is read-only; renaming the
 *   multi-segment grid renames each member, and the chain's member list must
 *   agree with the grids that point to it and share its name.
 * - No other level (for a level) or grid or multi-segment grid (for a grid)
 *   already has the name.
 * - Each renamed datum has one main-model header in the same partition, in
 *   its own category, is no group member and passes the global-parameter
 *   association check.
 *
 * The text is replaced in place and the record walked again to read it back.
 */

import { patchCompoundFile, readCfbStream, verifyPatchedCompoundFile } from "./cfb-patch.ts";
import { unverified, verifyElementParameter } from "./element-checks.ts";
import { editPartition, type PartitionRecordEdit } from "./partition-stream.ts";
import type { RecordWalk, WalkCapture } from "./record-walker.ts";
import {
  elementTableIds,
  encodeText,
  openRvtForWrite,
  recordClass,
  RvtWriteRefused,
  scanProjectRecords,
  splice,
  validateText,
  walkInteger,
  type RvtWriteSource,
} from "./source.ts";

export const DATUM_TEXT = -1008000n;

const OST_LEVELS = -2000240n;
const OST_GRIDS = -2000220n;
const OST_GRID_CHAINS = -2000221n;
const PROHIBITED = /[{}[\]|;<>?`~\\:\t\r\n\f\v]/;
const MEMBER_PAIR = "std::pair< int, ElementId >";

type DatumClass = "Level" | "Grid" | "GridChain";

type Datum = {
  partition: string;
  datumClass: DatumClass;
  body: Uint8Array;
  walk: RecordWalk;
  name: WalkCapture;
  /** The multi-segment grid a grid belongs to. */
  chain?: bigint;
};

export type DatumNameWriteResult = {
  bytes: Uint8Array;
  release: number;
  elementId: bigint;
  datumClass: DatumClass;
  previous: string;
  name: string;
  /** Every renamed datum: the element, and for a multi-segment grid its members. */
  renamed: bigint[];
  changedStreams: string[];
};

function readName(walk: RecordWalk, datumClass: DatumClass): WalkCapture {
  const [declaring, field] = datumClass === "GridChain" ? ["GridChain", "commonText"] : ["DatumPlane", "m_text"];
  const names = walk.captures.filter((c) => c.atRoot && c.declaringClass === declaring && c.field === field);
  if (!walk.exact || names.length !== 1 || names[0]!.kind !== "text" || !names[0]!.text) {
    throw unverified("A datum does not have an exact saved name.");
  }
  return names[0]!;
}

/**
 * The member grids listed by `GridChain.m_curveTagToGridsInChain`, ordered
 * by curve tag, or null when the map does not read exactly: at least two
 * `(tag, grid)` pairs with distinct tags and grids.
 */
export function chainMemberIds(walk: RecordWalk): bigint[] | null {
  const counts = walk.captures.filter(
    (c) => c.atRoot && c.count && c.declaringClass === "GridChain" && c.field === "m_curveTagToGridsInChain",
  );
  if (!walk.exact || counts.length !== 1 || counts[0]!.kind !== "integer" || counts[0]!.integer! < 2n) return null;
  const count = counts[0]!;
  // The map's pairs are the pair fields read between its count and the next root field.
  const next = walk.captures.find((c) => c.atRoot && c.offset > count.offset && c.queueIndex === -1)?.offset ?? Infinity;
  const fields = walk.captures.filter(
    (c) => c.queueIndex === -1 && c.declaringClass === MEMBER_PAIR && c.offset > count.offset && c.offset < next,
  );
  const order = new Map<bigint, bigint>();
  for (let i = 0; i < fields.length; i += 2) {
    const [first, second] = [fields[i], fields[i + 1]];
    if (
      first?.field !== "first" ||
      second?.field !== "second" ||
      first.kind !== "integer" ||
      second.kind !== "integer" ||
      first.integer! < 0n ||
      first.integer! > 0x7fffffffn ||
      second.integer! <= 0n ||
      order.has(first.integer!)
    ) {
      return null;
    }
    order.set(first.integer!, second.integer!);
  }
  const members = [...order.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, member]) => member);
  return BigInt(members.length) === count.integer && new Set(members).size === members.length ? members : null;
}

function scanDatums(source: RvtWriteSource, elementIds: Set<bigint>, elementId: bigint) {
  const { walker } = source;
  const datums = new Map<bigint, Datum>();
  const headers = new Map<bigint, { partition: string; category?: bigint; option?: bigint }>();
  const globals = new Set<bigint>();
  scanProjectRecords(source, (partition, record) => {
    if (!elementIds.has(record.owner) || record.body.length < 2) return;
    const className = walker.className(recordClass(record.body));
    if (record.channel === 101 && className === "ElementHeader") {
      const header = walker.walk(record.body, { rootOnly: true });
      const category = walkInteger(header, "ElementHeader", "m_categroryId");
      if (
        header.rootRead &&
        (record.owner === elementId || category === OST_LEVELS || category === OST_GRIDS || category === OST_GRID_CHAINS)
      ) {
        if (headers.has(record.owner)) throw unverified("A datum has duplicate project headers.");
        headers.set(record.owner, { partition, category, option: walkInteger(header, "ElementHeader", "m_designOptionId") });
      }
    }
    if (record.channel !== 102) return;
    if (className === "ParamElemGlobal") {
      if (globals.has(record.owner)) throw unverified("A global parameter has duplicate project records.");
      globals.add(record.owner);
    }
    if (className !== "Level" && className !== "Grid" && className !== "GridChain") return;
    const walk = walker.walk(record.body);
    if (!walk.exact || walkInteger(walk, "Element", "m_id") !== record.owner) {
      throw unverified("A datum record could not be read exactly.");
    }
    const name = readName(walk, className);
    let chain: bigint | undefined;
    if (className === "Grid") {
      const pointers = walk.captures.filter(
        (c) => c.queueIndex === -1 && c.declaringClass === "Grid" && c.field === "m_pGridChainMembershipCell",
      );
      const pointer = pointers.length === 1 && pointers[0]!.kind === "pointer" ? pointers[0]! : undefined;
      if (!pointer || pointer.integer! < 0n) throw unverified("A grid's chain membership could not be read exactly.");
      if (pointer.integer !== 0n) {
        const slot = pointer.targetQueueIndex;
        const chainId = slot === undefined ? undefined : walkInteger(walk, "GridChainMembershipCell", "m_gridChainId", slot);
        if (chainId === undefined || chainId <= 0n) {
          throw unverified("A member grid does not identify its multi-segment grid.");
        }
        chain = chainId;
      }
    }
    if (datums.has(record.owner)) throw unverified("A datum has duplicate project records.");
    datums.set(record.owner, { partition, datumClass: className, body: record.body, walk, name, chain });
  });
  return { datums, headers, globals };
}

/**
 * A copy of the RVT file with a level, grid or multi-segment grid renamed.
 * Only the partitions holding the renamed datums change; the result is read
 * back before it is returned.
 */
export function setDatumName(file: Uint8Array, elementId: bigint, value: string): DatumNameWriteResult {
  validateText(value);
  const name = value.trim();
  if (!name || PROHIBITED.test(name)) {
    throw new RvtWriteRefused("invalid-parameter-value", "A datum name must be non-empty and contain no prohibited characters.");
  }
  const source = openRvtForWrite(file);
  const elementIds = elementTableIds(source);
  if (!elementIds.has(elementId)) {
    throw new RvtWriteRefused("missing-element", `Element ${elementId} was not found in the element table.`);
  }
  const { datums, headers, globals } = scanDatums(source, elementIds, elementId);
  const target = datums.get(elementId);
  if (!target) {
    throw new RvtWriteRefused("unsupported-parameter-owner", "The element class does not have a verified writable datum name.");
  }
  if (target.chain !== undefined) {
    throw new RvtWriteRefused("read-only-parameter", "A multi-segment grid controls the names of its member grids.");
  }
  const affected = [elementId];
  if (target.datumClass === "GridChain") {
    const listed = chainMemberIds(target.walk);
    const members = [...datums].filter(([, datum]) => datum.chain === elementId).map(([id]) => id);
    if (
      !listed ||
      listed.length !== members.length ||
      !listed.every((id) => members.includes(id)) ||
      members.some((id) => datums.get(id)!.name.text !== target.name.text)
    ) {
      throw unverified("The multi-segment grid and its members disagree.");
    }
    affected.push(...listed);
  }
  const isLevel = target.datumClass === "Level";
  for (const [id, datum] of datums) {
    if (!affected.includes(id) && (datum.datumClass === "Level") === isLevel && datum.name.text === name) {
      throw new RvtWriteRefused("invalid-parameter-value", "A datum in this name group already has the requested name.");
    }
  }

  const replacement = encodeText(name);
  const edits = new Map<string, PartitionRecordEdit[]>();
  for (const id of affected) {
    const datum = datums.get(id)!;
    const category = { Level: OST_LEVELS, Grid: OST_GRIDS, GridChain: OST_GRID_CHAINS }[datum.datumClass];
    const header = headers.get(id);
    if (
      !header ||
      header.partition !== datum.partition ||
      header.category !== category ||
      header.option !== -1n ||
      datum.walk.queue.some((tag) => source.walker.isA(tag, "GroupMembership"))
    ) {
      throw unverified("The datum is outside a verified main-model context.");
    }
    verifyElementParameter(source, elementIds, globals, datum.walk, DATUM_TEXT);
    if (datum.name.text === name) continue;
    const body = splice(datum.body, datum.name.offset, 4 + 2 * datum.name.text!.length, replacement);
    const check = source.walker.walk(body);
    if (!check.exact || readName(check, datum.datumClass).text !== name) {
      throw unverified("The revised datum name could not be read back.");
    }
    edits.set(datum.partition, [...(edits.get(datum.partition) ?? []), { block: 0, channel: 102, owner: id, body }]);
  }
  const base = { release: source.release, elementId, datumClass: target.datumClass, previous: target.name.text!, name, renamed: affected };
  if (!edits.size) return { ...base, bytes: file.slice(), changedStreams: [] };

  const replacements = new Map<string, Uint8Array>();
  for (const [partition, records] of edits) {
    replacements.set(partition, editPartition(readCfbStream(file, partition, source.layout), source.tags, source.idWidth, records));
  }
  const bytes = patchCompoundFile(file, replacements);
  verifyPatchedCompoundFile(file, bytes, replacements);
  if (readDatumName(bytes, elementId) !== name) throw unverified("The written file does not read back the new name.");
  return { ...base, bytes, changedStreams: [...replacements.keys()] };
}

/** The saved name of a level, grid or multi-segment grid. */
export function readDatumName(file: Uint8Array, elementId: bigint): string {
  const source = openRvtForWrite(file);
  let found: string | undefined;
  scanProjectRecords(source, (_partition, record) => {
    if (record.owner !== elementId || record.channel !== 102) return;
    const className = source.walker.className(recordClass(record.body));
    if (className !== "Level" && className !== "Grid" && className !== "GridChain") return;
    if (found !== undefined) throw unverified("A datum has duplicate project records.");
    found = readName(source.walker.walk(record.body), className).text!;
  });
  if (found === undefined) {
    throw new RvtWriteRefused("unsupported-parameter-owner", "The element class does not have a verified writable datum name.");
  }
  return found;
}
