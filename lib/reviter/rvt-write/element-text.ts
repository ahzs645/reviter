/**
 * Writing Mark and Comments on walls without Revit.
 *
 * Follows RvtIO's `ParameterWriter` (MIT, copyright (c) 2026 mahach666; see
 * THIRD-PARTY-NOTICES.md) for the two built-in text parameters on a straight
 * wall (`SWall`) of the main model. A loaded family instance is refused here:
 * RvtIO checks family-declared parameters for those, and that check is not
 * ported yet.
 *
 * Before writing, all of these must hold:
 * - The element has exactly one header (channel 101) and one body (channel 102)
 *   in the project's own block.
 * - The header is an `ElementHeader` in the Walls category with no design option.
 * - The body is an `SWall` that the schema-driven walk reads exactly, with
 *   `Element.m_id` equal to the element id.
 * - It is no group member.
 * - It carries no global-parameter association. Walls with any association
 *   rows are refused, while RvtIO checks each row.
 * - The text store `Element.m_pParamValueSetAString` is a `ParamValueSetAString`
 *   of `ParamValueAString` rows `(m_paramId, m_value)`, sorted by id.
 *
 * An existing value is replaced in place; a first value is inserted at its
 * sorted position, or a store is created when the wall has none. The body is
 * walked again and must read the new value at the same place.
 */

import { patchCompoundFile, readCfbStream, verifyPatchedCompoundFile } from "./cfb-patch.ts";
import { editPartition } from "./partition-stream.ts";
import type { RecordWalk, RecordWalker, WalkCapture } from "./record-walker.ts";
import {
  encodeText,
  openRvtForWrite,
  recordClass,
  RvtWriteRefused,
  scanProjectRecords,
  splice,
  validateText,
  type RvtWriteSource,
} from "./source.ts";

export const ELEMENT_TEXT_PARAMETERS = {
  ALL_MODEL_MARK: -1001203n,
  ALL_MODEL_INSTANCE_COMMENTS: -1010106n,
} as const;

export type ElementTextParameter = keyof typeof ELEMENT_TEXT_PARAMETERS;

const OST_WALLS = -2000011n;
const STORE_CLASS = "ParamValueSetAString";
const ROW_CLASS = "ParamValueAString";

export type ElementTextWriteResult = {
  bytes: Uint8Array;
  release: number;
  elementId: bigint;
  partition: string;
  parameter: ElementTextParameter;
  /** The stored value before the write, or null when there was none. */
  previous: string | null;
  value: string;
  changedStreams: string[];
};

function unverified(message: string): RvtWriteRefused {
  return new RvtWriteRefused("unverified-parameter-storage", message);
}

type Located = { partition: string; header: Uint8Array; body: Uint8Array };

function locateElement(source: RvtWriteSource, elementId: bigint): Located {
  const headers: Uint8Array[] = [];
  const bodies: Array<{ partition: string; body: Uint8Array }> = [];
  scanProjectRecords(source, (partition, record) => {
    if (record.owner !== elementId) return;
    if (record.channel === 101) headers.push(record.body);
    if (record.channel === 102) bodies.push({ partition, body: record.body });
  });
  if (!bodies.length) throw new RvtWriteRefused("missing-element", `Element ${elementId} has no project record.`);
  if (bodies.length !== 1 || headers.length !== 1) {
    throw unverified(`Element ${elementId} has ${bodies.length} records and ${headers.length} headers; exactly one of each is written.`);
  }
  return { partition: bodies[0]!.partition, header: headers[0]!, body: bodies[0]!.body };
}

function rootInteger(walk: RecordWalk, declaring: string, field: string): bigint | undefined {
  const matches = walk.captures.filter((c) => c.atRoot && c.declaringClass === declaring && c.field === field && c.kind === "integer");
  return matches.length === 1 ? matches[0]!.integer : undefined;
}

function checkHeader(walker: RecordWalker, header: Uint8Array): void {
  if (walker.className(recordClass(header)) !== "ElementHeader") throw unverified("The element header is not an ElementHeader.");
  const walk = walker.walk(header, { rootOnly: true });
  if (!walk.rootRead) throw unverified("The element header could not be read.");
  if (rootInteger(walk, "ElementHeader", "m_designOptionId") !== -1n) {
    throw unverified("The element belongs to a design option, or its design option could not be read.");
  }
  if (rootInteger(walk, "ElementHeader", "m_categroryId") !== OST_WALLS) {
    throw unverified("The wall's category could not be verified as Walls.");
  }
}

type Store = { pointer: WalkCapture; slot: number | null; rowTag: number };

function readStore(source: RvtWriteSource, walk: RecordWalk): Store {
  const { walker } = source;
  const pointers = walk.captures.filter(
    (c) => c.atRoot && c.declaringClass === "Element" && c.field === `m_p${STORE_CLASS}` && c.kind === "pointer",
  );
  if (pointers.length !== 1) throw unverified("The root text store could not be read exactly.");
  const pointer = pointers[0]!;
  const storeTag = source.classIndex(STORE_CLASS);
  const rowTag = source.classIndex(ROW_CLASS);
  const storeFields = storeTag >= 0 ? walker.storedFields(storeTag) : [];
  const rowFields = rowTag >= 0 ? walker.storedFields(rowTag) : [];
  const set = storeFields[0]?.property;
  const reference = set?.staticType;
  if (
    storeFields.length !== 1 ||
    set!.name !== "m_paramSet" ||
    set!.fieldType !== 14 ||
    set!.itemMode !== 5 ||
    set!.loadingMode !== 0 ||
    !reference ||
    (reference.kind !== "inline" && reference.kind !== "reference") ||
    reference.index !== rowTag ||
    rowFields.length !== 2 ||
    rowFields[0]!.property.name !== "m_paramId" ||
    rowFields[1]!.property.name !== "m_value" ||
    rowFields[1]!.property.fieldType !== 8 ||
    ![0, 6].includes(rowFields[1]!.property.itemMode)
  ) {
    throw unverified("The text store layout could not be verified.");
  }
  const idField = rowFields[0]!.property;
  const idType = idField.staticType;
  if (!(idField.fieldType === 14 && idField.loadingMode === 0 && idType && idType.kind !== "none" && idType.kind !== "unresolved" &&
    walker.className(idType.index) === "ElementId")) {
    throw unverified("The text row's parameter id layout could not be verified.");
  }
  if (pointer.integer === 0n) return { pointer, slot: null, rowTag };
  if (pointer.integer !== BigInt(storeTag) || pointer.targetQueueIndex === undefined) {
    throw unverified("The root text store is not a ParamValueSetAString.");
  }
  return { pointer, slot: pointer.targetQueueIndex, rowTag };
}

type Row = { id: WalkCapture; value: WalkCapture };

function storeRows(walk: RecordWalk, slot: number): Row[] {
  const captures = walk.captures.filter((c) => c.queueIndex === slot);
  const rows: Row[] = [];
  for (let i = 0; i < captures.length; i += 1) {
    const capture = captures[i]!;
    if (capture.declaringClass !== ROW_CLASS || capture.field !== "m_paramId") continue;
    const value = captures[i + 1];
    if (!value || value.declaringClass !== ROW_CLASS || value.field !== "m_value" || value.kind !== "text" || !capture.isElementId) {
      throw unverified("A text row could not be read exactly.");
    }
    rows.push({ id: capture, value });
  }
  return rows;
}

function findRow(walk: RecordWalk, store: Store, parameterId: bigint): Row | null {
  const all = walk.captures.filter(
    (c) => c.declaringClass === ROW_CLASS && c.field === "m_paramId" && c.integer === parameterId,
  );
  if (!all.length) return null;
  if (store.slot === null || all.length !== 1 || all[0]!.queueIndex !== store.slot) {
    throw unverified(`No unique stored value was found for parameter ${parameterId}.`);
  }
  return storeRows(walk, store.slot).find((row) => row.id === all[0]) ?? null;
}

function checkElement(source: RvtWriteSource, located: Located, elementId: bigint): RecordWalk {
  const { walker } = source;
  checkHeader(walker, located.header);
  const ownerClass = walker.className(recordClass(located.body));
  if (ownerClass !== "SWall") {
    throw new RvtWriteRefused(
      "unsupported-parameter-owner",
      `Element ${elementId} is a ${ownerClass ?? "record of unknown class"}; Mark and Comments are written on walls (SWall) only.`,
    );
  }
  const walk = walker.walk(located.body);
  if (!walk.exact || walk.emptyEntityAt >= 0) throw unverified("The element record could not be read exactly.");
  if (rootInteger(walk, "Element", "m_id") !== elementId) throw unverified("The element record does not restate its id.");
  if (walk.queue.some((tag) => walker.isA(tag, "GroupMembership"))) {
    throw unverified("The element is a group member, which has not been verified for writing.");
  }
  walk.queue.forEach((tag, slot) => {
    if (!walker.isA(tag, "ParametrizedElemParamsCellBase")) return;
    const counts = walk.captures.filter((c) => c.queueIndex === slot && c.count);
    if (walker.className(tag) !== "ProjectParametrizedElemParamsCell" || counts.some((c) => c.integer !== 0n)) {
      throw unverified("The element has global parameter associations, which are not written yet.");
    }
  });
  return walk;
}

function updatedBody(source: RvtWriteSource, located: Located, walk: RecordWalk, parameterId: bigint, value: string): Uint8Array {
  const body = located.body;
  const store = readStore(source, walk);
  const existing = findRow(walk, store, parameterId);
  const text = encodeText(value);
  if (existing) {
    const length = 4 + 2 * existing.value.text!.length;
    return splice(body, existing.value.offset, length, text);
  }
  const row = new Uint8Array(source.idWidth + text.length);
  const view = new DataView(row.buffer);
  if (source.idWidth === 8) view.setBigInt64(0, parameterId, true);
  else view.setInt32(0, Number(parameterId), true);
  row.set(text, source.idWidth);

  if (store.slot === null) {
    // No store yet: point the root at a new ParamValueSetAString and place it where its queue position starts.
    const position = store.pointer.queuePosition;
    if (position === undefined || position > walk.queue.length) throw unverified("The empty text-store pointer could not be verified.");
    const handle = new DataView(body.buffer, body.byteOffset, body.byteLength).getUint32(store.pointer.offset, true);
    if (handle !== 0) throw unverified("The empty text-store pointer could not be verified.");
    const payload = new Uint8Array(4 + row.length);
    new DataView(payload.buffer).setUint32(0, 1, true);
    payload.set(row, 4);
    const start = position === walk.queue.length ? body.length : walk.queueStart[position]!;
    const pointer = new Uint8Array(6);
    new DataView(pointer.buffer).setUint32(0, 0xffffffff, true);
    new DataView(pointer.buffer).setUint16(4, source.classIndex(STORE_CLASS), true);
    return splice(splice(body, start, 0, payload), store.pointer.offset, 4, pointer);
  }

  const rows = storeRows(walk, store.slot);
  const countAt = walk.queueStart[store.slot]!;
  const endAt = store.slot + 1 === walk.queue.length ? body.length : walk.queueStart[store.slot + 1]!;
  const view2 = new DataView(body.buffer, body.byteOffset, body.byteLength);
  if (
    view2.getUint32(countAt, true) !== rows.length ||
    rows.some((r) => r.id.offset < countAt + 4 || r.id.offset >= endAt) ||
    rows.some((r, i) => i > 0 && rows[i - 1]!.id.integer! >= r.id.integer!)
  ) {
    throw unverified("The existing text rows are not uniquely sorted by id.");
  }
  const next = rows.find((r) => r.id.integer! > parameterId);
  const insertAt = next ? next.id.offset : rows.length ? endAt : countAt + 4;
  if (!next && rows.length && rows[rows.length - 1]!.value.offset + 4 + 2 * rows[rows.length - 1]!.value.text!.length !== endAt) {
    throw unverified("The text store does not end where its last row ends.");
  }
  const updated = splice(body, insertAt, 0, row);
  new DataView(updated.buffer).setUint32(countAt, rows.length + 1, true);
  return updated;
}

/** The stored value of Mark or Comments on a wall, or null when it has none. */
export function readElementText(file: Uint8Array, elementId: bigint, parameter: ElementTextParameter): string | null {
  const source = openRvtForWrite(file);
  const located = locateElement(source, elementId);
  const walk = checkElement(source, located, elementId);
  const row = findRow(walk, readStore(source, walk), ELEMENT_TEXT_PARAMETERS[parameter]);
  return row ? row.value.text! : null;
}

/**
 * A copy of the RVT file with Mark or Comments set on one wall. Every stream
 * but the wall's partition keeps its bytes; the result is read back before it
 * is returned.
 */
export function setElementText(
  file: Uint8Array,
  elementId: bigint,
  parameter: ElementTextParameter,
  value: string,
): ElementTextWriteResult {
  const parameterId = ELEMENT_TEXT_PARAMETERS[parameter];
  if (parameterId === undefined) throw new RvtWriteRefused("unsupported-parameter", `Writing ${String(parameter)} has not been verified.`);
  validateText(value);
  const source = openRvtForWrite(file);
  const located = locateElement(source, elementId);
  const walk = checkElement(source, located, elementId);
  const before = findRow(walk, readStore(source, walk), parameterId);
  const base = {
    release: source.release,
    elementId,
    partition: located.partition,
    parameter,
    previous: before ? before.value.text! : null,
    value,
  };
  if (before && before.value.text === value) return { ...base, bytes: file.slice(), changedStreams: [] };

  const body = updatedBody(source, located, walk, parameterId, value);
  const check = source.walker.walk(body);
  const after = check.exact ? findRow(check, readStore(source, check), parameterId) : null;
  if (!after || after.value.text !== value || (before && after.value.offset !== before.value.offset)) {
    throw unverified("The updated element record could not be read back.");
  }
  const partition = editPartition(readCfbStream(file, located.partition, source.layout), source.tags, source.idWidth, [
    { block: 0, channel: 102, owner: elementId, body },
  ]);
  const replacements = new Map([[located.partition, partition]]);
  const bytes = patchCompoundFile(file, replacements);
  verifyPatchedCompoundFile(file, bytes, replacements);
  if (readElementText(bytes, elementId, parameter) !== value) throw unverified("The written file does not read back the new value.");
  return { ...base, bytes, changedStreams: [located.partition] };
}
