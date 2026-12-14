/**
 * Writing built-in text parameters without Revit: Mark and Comments on walls
 * and loaded family instances, and type identity (Type Mark, Type Comments,
 * Description, Manufacturer, Model, URL, Fire Rating) on wall types and loaded
 * family types.
 *
 * Follows RvtIO's `ParameterWriter` and `LoadedFamilyParameterWriter` (MIT,
 * copyright (c) 2026 mahach666; see THIRD-PARTY-NOTICES.md). Before writing,
 * all of these must hold, as in RvtIO:
 * - The element is in `Global/ElemTable` and has exactly one body record
 *   (channel 102) in the project's own block; its header (channel 101) is an
 *   `ElementHeader` with no design option, which states its category.
 * - The owner class suits the parameter: Mark and Comments on a straight wall
 *   (`SWall`) or a family instance (`FamilyInstance`); type identity on a
 *   `BasicWallType` or a `FamilySymbol`; Fire Rating only on a wall type or a
 *   door type. Walls and wall types must be in the Walls category. On a loaded
 *   family, any parameter but Mark needs a door, window, furniture or
 *   generic-model category (the ones RvtIO verified).
 * - The body walks exactly from the schema, with `Element.m_id` equal to the
 *   element id, and it is no group member.
 * - Each global-parameter association of the element is an ordinary one to a
 *   global parameter of the project, and none controls this parameter (that
 *   one is read-only).
 * - For a family instance or type, the checks of `family-checks.ts`: a
 *   top-level instance; unique master and effective types and loaded family;
 *   not in place; the element's category; no value declared by the family
 *   itself; the parameter stored nowhere but the value sets of the instance,
 *   or of the type and each type derived from its master.
 * - The text store `Element.m_pParamValueSetAString` is a
 *   `ParamValueSetAString` of `ParamValueAString` rows `(m_paramId, m_value)`,
 *   sorted by id, and the parameter has at most one value anywhere.
 *
 * An existing value is replaced in place; a first value is inserted at its
 * sorted position, or a store is created when the element has none. A first
 * value needs a record without extensible-storage entities. The body is walked
 * again and must read the new value at the same place.
 *
 * Some families keep a type identity field in each type's own `FamilyParams`
 * row rather than in a value set. On a door, window, furniture or
 * generic-model type, that row is rewritten instead, together with the stored
 * copy in each derived type, which must hold the same value; the field must
 * not feed a family formula.
 */

import { patchCompoundFile, readCfbStream, verifyPatchedCompoundFile } from "./cfb-patch.ts";
import { editPartition } from "./partition-stream.ts";
import { mainModelHeader, unverified, verifyElementParameter } from "./element-checks.ts";
import {
  checkFormulaDependencies,
  familyStore,
  hasIdentityStorage,
  localReferences,
  namedRow,
  namedText,
  readOwnership,
  verifyLocalSymbolStores,
  verifyLocalValueEdit,
  type SymbolRecord,
} from "./family-checks.ts";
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

export const ELEMENT_TEXT_PARAMETERS = {
  ALL_MODEL_MARK: -1001203n,
  ALL_MODEL_INSTANCE_COMMENTS: -1010106n,
  ALL_MODEL_TYPE_MARK: -1001405n,
  ALL_MODEL_TYPE_COMMENTS: -1010105n,
  ALL_MODEL_DESCRIPTION: -1010103n,
  ALL_MODEL_MANUFACTURER: -1010108n,
  ALL_MODEL_MODEL: -1010109n,
  ALL_MODEL_URL: -1010104n,
  FIRE_RATING: -1001206n,
} as const;

/** The type identity fields RvtIO writes as text on wall and family types. */
const TYPE_IDENTITY = new Set<bigint>([
  ELEMENT_TEXT_PARAMETERS.ALL_MODEL_TYPE_MARK,
  ELEMENT_TEXT_PARAMETERS.ALL_MODEL_TYPE_COMMENTS,
  ELEMENT_TEXT_PARAMETERS.ALL_MODEL_DESCRIPTION,
  ELEMENT_TEXT_PARAMETERS.ALL_MODEL_MANUFACTURER,
  ELEMENT_TEXT_PARAMETERS.ALL_MODEL_MODEL,
  ELEMENT_TEXT_PARAMETERS.ALL_MODEL_URL,
  ELEMENT_TEXT_PARAMETERS.FIRE_RATING,
]);

export type ElementTextParameter = keyof typeof ELEMENT_TEXT_PARAMETERS;

const OST_WALLS = -2000011n;
const OST_DOORS = -2000023n;
const OST_WINDOWS = -2000014n;
const OST_FURNITURE = -2000080n;
const OST_GENERIC_MODEL = -2000151n;
const STORE_CLASS = "ParamValueSetAString";
const ROW_CLASS = "ParamValueAString";

export type ElementTextWriteResult = {
  bytes: Uint8Array;
  release: number;
  elementId: bigint;
  /** The partition holding the element's record. */
  partition: string;
  parameter: ElementTextParameter;
  /** Every record rewritten: the element, or for a family type its stored copies on its derived types too. */
  records: bigint[];
  /** The stored value before the write, or null when there was none. */
  previous: string | null;
  value: string;
  changedStreams: string[];
};

type Located = {
  partition: string;
  body: Uint8Array;
  /** The category the element's main-model header states, when it has exactly one. */
  category: bigint | undefined;
  elementIds: Set<bigint>;
  /** Global parameters of the project (`ParamElemGlobal` records). */
  globals: Set<bigint>;
};

function locateElement(source: RvtWriteSource, elementId: bigint): Located {
  const elementIds = elementTableIds(source);
  if (!elementIds.has(elementId)) {
    throw new RvtWriteRefused("missing-element", `Element ${elementId} was not found in the element table.`);
  }
  const { walker } = source;
  const terminator = source.idWidth === 8 ? 0xffffffffffffffffn : 0xffffffffn;
  const globalTag = source.classIndex("ParamElemGlobal");
  const globals = new Set<bigint>();
  let sawHeader = false;
  let category: bigint | undefined;
  let found: { partition: string; body: Uint8Array } | undefined;
  scanProjectRecords(source, (partition, record) => {
    if (record.owner === terminator) return;
    if (record.channel === 101) {
      if (record.owner !== elementId) return;
      if (sawHeader) {
        category = undefined;
        return;
      }
      sawHeader = true;
      const header = mainModelHeader(walker, record.body);
      const stated = header ? walkInteger(header, "ElementHeader", "m_categroryId") : undefined;
      category = stated !== undefined && stated >= -0x80000000n && stated <= 0x7fffffffn ? stated : undefined;
      return;
    }
    if (record.channel !== 102) return;
    if (globalTag >= 0 && recordClass(record.body) === globalTag) {
      if (!elementIds.has(record.owner) || globals.has(record.owner)) {
        throw unverified("A global parameter does not have a unique project record.");
      }
      globals.add(record.owner);
    }
    if (record.owner !== elementId) return;
    if (found) throw unverified(`Element ${elementId} has more than one project record.`);
    found = { partition, body: record.body };
  });
  if (!found) throw unverified(`No project record was found for element ${elementId}.`);
  return { ...found, category, elementIds, globals };
}

type RecordEdit = { partition: string; owner: bigint; body: Uint8Array };

/**
 * RvtIO's `TryPlanTypeIdentity`. A loaded family can declare an identity
 * field in its own store and keep the value in each type's `FamilyParams`
 * rather than in the value sets. When the addressed primary type does, the
 * row is rewritten there and in each derived type's stored copy, which must
 * hold the same value. Returns null when the type keeps no such row, so the
 * value set is written instead.
 */
function typeIdentityEdits(
  source: RvtWriteSource,
  located: Located,
  elementId: bigint,
  walk: RecordWalk,
  parameterId: bigint,
  value: string,
): { previous: string; edits: RecordEdit[] } | null {
  const { walker } = source;
  const ownership = readOwnership(source, located, elementId, walk, false);
  const { family, familyId, display: target, symbols, masterIds } = ownership;
  const linked = walkInteger(target.root, "FamilySymbol", "m_masterId");
  const derivedTarget = linked !== undefined && linked > 0n;
  if ((derivedTarget && masterIds.has(target.id)) || family.emptyEntityAt >= 0 || walk.emptyEntityAt >= 0) {
    throw unverified("The loaded identity field requires a verified primary symbol and supported derived copies.");
  }
  checkFormulaDependencies(family, parameterId);
  checkFormulaDependencies(walk, parameterId);
  const declaration = namedRow(familyStore(source, family, "FamilyBase", "m_familyParams"), parameterId, false);
  const row = namedRow(familyStore(source, walk, "FamilySymbol", "m_pParams"), parameterId, false);
  if ((declaration === null) !== (row === null) || localReferences(walk, parameterId) !== (row === null ? 0 : 1)) {
    throw unverified("The loaded identity field has an ambiguous parameter store.");
  }
  if (!row) {
    if (symbols.size !== 1) verifyLocalSymbolStores(source, elementId, walk, ownership, parameterId, probe(source, parameterId));
    return null;
  }
  if (derivedTarget) throw unverified("An imported identity value must be edited on the primary symbol.");
  if (!hasIdentityStorage(declaration!) || !hasIdentityStorage(row) || findRow(walk, readStore(source, walk), parameterId)) {
    throw unverified("The loaded identity field has an unverified value or competing typed store.");
  }
  const original = namedText(row);
  const replacement = encodeText(value);
  const edits: RecordEdit[] = [];
  const replaceNamed = (owner: SymbolRecord, at: { offset: number; length: number; text: string }) => {
    if (at.text === value) return;
    const body = splice(owner.body, at.offset, at.length, replacement);
    const check = walker.walk(body);
    const back = check.exact ? namedText(namedRow(familyStore(source, check, "FamilySymbol", "m_pParams"), parameterId, true)!) : null;
    if (!back || back.text !== value || back.offset !== at.offset || localReferences(check, parameterId) !== 1) {
      throw unverified("The loaded identity value could not be read back.");
    }
    edits.push({ partition: owner.partition, owner: owner.id, body });
  };
  replaceNamed(target, original);
  for (const [id, symbol] of symbols) {
    if (id === target.id) continue;
    if (
      !symbol ||
      masterIds.has(id) ||
      walkInteger(symbol.root, "FamilySymbol", "m_familyId") !== familyId ||
      walkInteger(symbol.root, "FamilySymbol", "m_ownerInstanceId") !== -1n
    ) {
      throw unverified("A derived family symbol could not be verified for the identity edit.");
    }
    const full = walker.walk(symbol.body);
    verifyElementParameter(source, located.elementIds, located.globals, full, parameterId);
    checkFormulaDependencies(full, parameterId);
    const copy = namedRow(familyStore(source, full, "FamilySymbol", "m_pParams"), parameterId, true)!;
    const at = namedText(copy);
    if (
      full.emptyEntityAt >= 0 ||
      localReferences(full, parameterId) !== 1 ||
      !hasIdentityStorage(copy) ||
      findRow(full, readStore(source, full), parameterId) ||
      full.queue.some((tag) => walker.isA(tag, "GroupMembership"))
    ) {
      throw unverified("A stored identity copy has an unverified layout.");
    }
    if (at.text !== original.text) throw unverified("A stored identity copy cannot be verified against its primary symbol.");
    replaceNamed(symbol, at);
  }
  return { previous: original.text, edits };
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
    (c) => c.declaringClass.startsWith("ParamValue") && c.field === "m_paramId" && c.integer === parameterId,
  );
  if (!all.length) return null;
  if (store.slot === null || all.length !== 1 || all[0]!.declaringClass !== ROW_CLASS || all[0]!.queueIndex !== store.slot) {
    throw unverified(`No unique stored value was found for parameter ${parameterId}.`);
  }
  return storeRows(walk, store.slot).find((row) => row.id === all[0]) ?? null;
}

/** RvtIO's `FindValue` for text, as a probe for the family checks. */
function probe(source: RvtWriteSource, parameterId: bigint) {
  return (walk: RecordWalk) => void findRow(walk, readStore(source, walk), parameterId);
}

type Checked = { walk: RecordWalk; ownerClass: string; firstValueAllowed: boolean; namedIdentity: boolean };

/**
 * RvtIO's `ParameterWriter.Plan` checks for a built-in text parameter on an
 * element: which classes and categories carry it, an exact walk, no group
 * membership, the global-parameter associations and, for loaded families,
 * the family ownership checks.
 */
function checkElement(source: RvtWriteSource, located: Located, elementId: bigint, parameterId: bigint): Checked {
  const { walker } = source;
  const comments = parameterId === ELEMENT_TEXT_PARAMETERS.ALL_MODEL_INSTANCE_COMMENTS;
  const mark = parameterId === ELEMENT_TEXT_PARAMETERS.ALL_MODEL_MARK || parameterId === ELEMENT_TEXT_PARAMETERS.ALL_MODEL_TYPE_MARK;
  const typeIdentity = TYPE_IDENTITY.has(parameterId);
  const ownerClass = walker.className(recordClass(located.body)) ?? "record of unknown class";
  const category = located.category;
  const allowed =
    parameterId === ELEMENT_TEXT_PARAMETERS.FIRE_RATING
      ? ownerClass === "BasicWallType" || (ownerClass === "FamilySymbol" && category === OST_DOORS)
      : typeIdentity
        ? ownerClass === "BasicWallType" || ownerClass === "FamilySymbol"
        : ownerClass === "SWall" || ownerClass === "FamilyInstance";
  if (!allowed) {
    throw new RvtWriteRefused(
      "unsupported-parameter-owner",
      `Element ${elementId} is a ${ownerClass}; this parameter is written on ${typeIdentity ? "wall types (BasicWallType) and family types (FamilySymbol)" : "walls (SWall) and family instances (FamilyInstance)"}.`,
    );
  }
  if ((mark || typeIdentity) && (ownerClass === "SWall" || ownerClass === "BasicWallType") && category !== OST_WALLS) {
    throw unverified("The wall's category or design option could not be verified for writing.");
  }
  const loadedFamily = ownerClass === "FamilyInstance" || ownerClass === "FamilySymbol";
  const doorWindowFurniture = category === OST_DOORS || category === OST_WINDOWS || category === OST_FURNITURE;
  const loadedCategoryIdentity = typeIdentity && !mark && ownerClass === "FamilySymbol" && doorWindowFurniture;
  const loadedCategoryInstance = comments && ownerClass === "FamilyInstance" && doorWindowFurniture;
  if (!mark && loadedFamily && !loadedCategoryIdentity && !loadedCategoryInstance && category !== OST_GENERIC_MODEL) {
    throw unverified("The built-in parameter's availability and writability have not been verified for this family category.");
  }
  const walk = walker.walk(located.body);
  if (!walk.exact || !walk.captures.some((c) => c.atRoot && c.declaringClass === "Element" && c.field === "m_id" && c.integer === elementId)) {
    throw unverified("The element record could not be read exactly.");
  }
  if (walk.queue.some((tag) => walker.isA(tag, "GroupMembership"))) {
    throw unverified("The element has a group membership that has not been verified for writing.");
  }
  verifyElementParameter(source, located.elementIds, located.globals, walk, parameterId);
  const genericNamedIdentity =
    typeIdentity && !mark && ownerClass === "FamilySymbol" && category === OST_GENERIC_MODEL &&
    walk.captures.some((c) => c.declaringClass === "NamedParam" && c.field === "m_paramId" && c.integer === parameterId);
  const namedIdentity = loadedCategoryIdentity || genericNamedIdentity;
  if (loadedFamily && !namedIdentity) {
    verifyLocalValueEdit(source, located, elementId, walk, parameterId, ownerClass === "FamilyInstance", probe(source, parameterId));
  }
  return {
    walk,
    ownerClass,
    namedIdentity,
    firstValueAllowed: walk.emptyEntityAt < 0 && !(comments && ownerClass === "SWall" && category !== OST_WALLS),
  };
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


/**
 * The stored value of a built-in text parameter on an element, or null when
 * it has none: the value-set row, or for a family type that keeps the field
 * in its own `FamilyParams` store, that row. Reading needs only an exact walk
 * and a verified store, not the checks a write makes.
 */
export function readElementText(file: Uint8Array, elementId: bigint, parameter: ElementTextParameter): string | null {
  const source = openRvtForWrite(file);
  const parameterId = ELEMENT_TEXT_PARAMETERS[parameter];
  const located = locateElement(source, elementId);
  const walk = source.walker.walk(located.body);
  if (!walk.exact || walkInteger(walk, "Element", "m_id") !== elementId) {
    throw unverified("The element record could not be read exactly.");
  }
  const row = findRow(walk, readStore(source, walk), parameterId);
  if (row) return row.value.text!;
  if (TYPE_IDENTITY.has(parameterId) && source.walker.className(recordClass(located.body)) === "FamilySymbol") {
    const named = namedRow(familyStore(source, walk, "FamilySymbol", "m_pParams"), parameterId, false);
    if (named) return namedText(named).text;
  }
  return null;
}

/**
 * A copy of the RVT file with a built-in text parameter set on one wall,
 * family instance, wall type or family type. Only the partitions of the
 * rewritten records change; the result is read back before it is returned.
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
  const { walk, firstValueAllowed, namedIdentity } = checkElement(source, located, elementId, parameterId);
  const base = { release: source.release, elementId, partition: located.partition, parameter, value };

  let previous: string | null;
  let edits: RecordEdit[];
  const identity = namedIdentity ? typeIdentityEdits(source, located, elementId, walk, parameterId, value) : null;
  if (identity) {
    previous = identity.previous;
    edits = identity.edits;
  } else {
    const before = findRow(walk, readStore(source, walk), parameterId);
    if (!before && !firstValueAllowed) {
      throw unverified("The first value requires a verified main-model element and parameter store.");
    }
    previous = before ? before.value.text! : null;
    edits = [];
    if (!before || before.value.text !== value) {
      const body = updatedBody(source, located, walk, parameterId, value);
      const check = source.walker.walk(body);
      const after = check.exact ? findRow(check, readStore(source, check), parameterId) : null;
      if (!after || after.value.text !== value || (before && after.value.offset !== before.value.offset)) {
        throw unverified("The updated element record could not be read back.");
      }
      edits.push({ partition: located.partition, owner: elementId, body });
    }
  }
  if (!edits.length) return { ...base, previous, records: [], bytes: file.slice(), changedStreams: [] };

  const byPartition = new Map<string, RecordEdit[]>();
  for (const edit of edits) byPartition.set(edit.partition, [...(byPartition.get(edit.partition) ?? []), edit]);
  const replacements = new Map<string, Uint8Array>();
  for (const [partition, records] of byPartition) {
    replacements.set(
      partition,
      editPartition(
        readCfbStream(file, partition, source.layout),
        source.tags,
        source.idWidth,
        records.map((edit) => ({ block: 0, channel: 102, owner: edit.owner, body: edit.body })),
      ),
    );
  }
  const bytes = patchCompoundFile(file, replacements);
  verifyPatchedCompoundFile(file, bytes, replacements);
  if (readElementText(bytes, elementId, parameter) !== value) throw unverified("The written file does not read back the new value.");
  return { ...base, previous, records: edits.map((edit) => edit.owner), bytes, changedStreams: [...replacements.keys()] };
}
