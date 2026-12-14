/**
 * Writing project and shared parameter values without Revit.
 *
 * Follows RvtIO's `ParameterWriter` and `UserParameterWriter` (MIT, copyright
 * (c) 2026 mahach666; see THIRD-PARTY-NOTICES.md) for a parameter defined in
 * the project (`ParamElemProject`) or loaded from a shared parameter file
 * (`ParamElemExternal`) and bound to the element's category. As in RvtIO:
 * - The element is in `Global/ElemTable`, has one header and one body record
 *   in the project's block, walks exactly, is no group member and passes the
 *   global-parameter association check.
 * - The owner class is one RvtIO verified (walls, floors, roofs, ceilings,
 *   rooms, levels, grids and their types, family instances and types) and its
 *   main-model category is the one that class belongs to.
 * - The definition walks exactly, is not read-only, and exactly one of its
 *   bindings names the element's category, as an instance binding for an
 *   instance and a type binding for a type.
 * - On a family instance or type, the parameter is bound in the project and
 *   the family checks of {@link verifyLocalValueEdit} hold.
 * - The value is stored once, in the value set of its storage type, whose
 *   rows are sorted by parameter id.
 *
 * Reviter ports the text, integer and Yes/No definitions. Numbers with units,
 * materials, family type references, clearing a value, values of parameters
 * declared inside a loaded family and global parameters are refused as
 * `unsupported-parameter`; RvtIO writes some of them.
 */

import { patchCompoundFile, readCfbStream, verifyPatchedCompoundFile } from "./cfb-patch.ts";
import { mainModelHeader, unverified, verifyElementParameter } from "./element-checks.ts";
import { verifyLocalValueEdit } from "./family-checks.ts";
import { editPartition } from "./partition-stream.ts";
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

type Storage = "text" | "integer";

const STORE = {
  text: { store: "ParamValueSetAString", row: "ParamValueAString", kind: "text" },
  integer: { store: "ParamValueSetInt", row: "ParamValueInt", kind: "integer" },
} as const;

/** The owner classes RvtIO verified, with their category and binding kind (1 instance, 2 type). */
const OWNERS: Record<string, { category?: bigint; kind: 1n | 2n }> = {
  SWall: { category: -2000011n, kind: 1n },
  BasicWallType: { category: -2000011n, kind: 2n },
  RoomElem: { category: -2000160n, kind: 1n },
  Floor: { category: -2000032n, kind: 1n },
  FloorAttributes: { category: -2000032n, kind: 2n },
  ProfileRoof: { category: -2000035n, kind: 1n },
  RoofAttributes: { category: -2000035n, kind: 2n },
  Ceiling: { category: -2000038n, kind: 1n },
  CompoundCeilingType: { category: -2000038n, kind: 2n },
  Level: { category: -2000240n, kind: 1n },
  LevelAttributes: { category: -2000240n, kind: 2n },
  Grid: { category: -2000220n, kind: 1n },
  GridAttributes: { category: -2000220n, kind: 2n },
  GridChain: { category: -2000221n, kind: 1n },
  FamilyInstance: { kind: 1n },
  FamilySymbol: { kind: 2n },
};

export type UserParameterValue = string | number;

export type UserParameterWriteResult = {
  bytes: Uint8Array;
  release: number;
  elementId: bigint;
  parameterId: bigint;
  partition: string;
  /** The definition class: `ParamDefString`, `ParamDefInt` or `ParamDefYesNo`. */
  definition: string;
  previous: UserParameterValue | null;
  value: UserParameterValue;
  changedStreams: string[];
};

type Scan = {
  partition: string;
  body: Uint8Array;
  category: bigint | undefined;
  definition: Uint8Array | undefined;
  bindings: Map<bigint, Uint8Array | null>;
  globals: Set<bigint>;
};

function scan(source: RvtWriteSource, elementIds: Set<bigint>, elementId: bigint, parameterId: bigint): Scan {
  const { walker } = source;
  const terminator = source.idWidth === 8 ? 0xffffffffffffffffn : 0xffffffffn;
  let sawHeader = false;
  let category: bigint | undefined;
  let found: { partition: string; body: Uint8Array } | undefined;
  let definition: Uint8Array | undefined;
  const bindings = new Map<bigint, Uint8Array | null>();
  const globals = new Set<bigint>();
  scanProjectRecords(source, (partition, record) => {
    if (record.owner === terminator) return;
    if (record.channel === 101) {
      if (record.owner !== elementId) return;
      if (sawHeader) throw unverified(`Element ${elementId} has more than one project header.`);
      sawHeader = true;
      const header = mainModelHeader(walker, record.body);
      const stated = header ? walkInteger(header, "ElementHeader", "m_categroryId") : undefined;
      category = stated !== undefined && stated >= -0x80000000n && stated <= 0x7fffffffn ? stated : undefined;
      return;
    }
    if (record.channel !== 102) return;
    const className = record.body.length >= 2 ? walker.className(recordClass(record.body)) : undefined;
    if (className === "ParamElemGlobal") {
      if (!elementIds.has(record.owner) || globals.has(record.owner)) {
        throw unverified("A global parameter does not have a unique project record.");
      }
      globals.add(record.owner);
    }
    if (record.owner === parameterId) {
      if (definition) throw unverified(`Parameter definition ${parameterId} has more than one project record.`);
      definition = record.body;
    }
    if (className === "ParamBinding" && elementIds.has(record.owner)) {
      bindings.set(record.owner, bindings.has(record.owner) ? null : record.body);
    }
    if (record.owner !== elementId) return;
    if (found) throw unverified(`Element ${elementId} has more than one project record.`);
    found = { partition, body: record.body };
  });
  if (!found) throw unverified(`No project record was found for element ${elementId}.`);
  return { ...found, category, definition, bindings, globals };
}

/** The `m_bindingIds` of a definition: the count and the ids, read among the root fields. */
function bindingIds(definition: RecordWalk): { count: bigint | undefined; ids: bigint[] } {
  const fields = definition.captures.filter(
    (c) => c.atRoot && c.field === "m_bindingIds" && (c.declaringClass === "ParamElemProject" || c.declaringClass === "ParamElemExternal"),
  );
  const counts = fields.filter((c) => c.count);
  return {
    count: counts.length === 1 && counts[0]!.kind === "integer" ? counts[0]!.integer : undefined,
    ids: fields.filter((c) => !c.count).map((c) => c.integer!),
  };
}

/** RvtIO's `ReadDefinition`: the definition walk and the queue slot of its `ParamDef`. */
function readDefinition(source: RvtWriteSource, body: Uint8Array, parameterId: bigint): { walk: RecordWalk; slot: number } {
  const walk = source.walker.walk(body);
  const kind = walk.exact && walkInteger(walk, "Element", "m_id") === parameterId ? walkInteger(walk, "ParamElem", "m_pParamDef") : undefined;
  const slots = kind === undefined ? [] : walk.queue.flatMap((tag, index) => (BigInt(tag) === kind ? [index] : []));
  const readOnly = slots.length === 1 ? walkInteger(walk, "ParamDef", "m_readOnly", slots[0]) : undefined;
  if (slots.length !== 1 || walkInteger(walk, "ParamDef", "m_paramElemId", slots[0]) !== parameterId || readOnly === undefined) {
    throw unverified("The parameter definition could not be read exactly.");
  }
  if (readOnly !== 0n) throw new RvtWriteRefused("read-only-parameter", `Parameter ${parameterId} is marked read-only in its definition.`);
  return { walk, slot: slots[0]! };
}

/** RvtIO's `ReadBoundDefinition` for an assignment (not a clearing). */
function readBoundDefinition(source: RvtWriteSource, ownerClass: string, category: bigint | undefined, found: Scan, parameterId: bigint) {
  const owner = OWNERS[ownerClass];
  if (!owner) throw new RvtWriteRefused("unsupported-parameter-owner", "Writing user parameters on this element class has not been verified.");
  const loadedFamily = ownerClass === "FamilyInstance" || ownerClass === "FamilySymbol";
  const expected = owner.category ?? category;
  if (category === undefined || category >= -1n || category !== expected) {
    throw unverified("The element's category or design option could not be verified for writing.");
  }
  const definition = found.definition;
  if (!definition || definition.length < 2) throw unverified("The parameter definition record was not found.");
  const definitionClass = source.walker.className(recordClass(definition));
  if (definitionClass !== "ParamElemExternal" && definitionClass !== "ParamElemProject") {
    throw new RvtWriteRefused("unsupported-parameter", "The parameter must have a project or shared definition bound in this project.");
  }
  const { walk, slot } = readDefinition(source, definition, parameterId);
  const { count, ids } = bindingIds(walk);
  if (loadedFamily && count === 0n) {
    throw new RvtWriteRefused("unsupported-parameter", "This edit requires a project-bound parameter declared outside the loaded family.");
  }
  if (!ids.length || count !== BigInt(ids.length) || new Set(ids).size !== ids.length) {
    throw unverified("The parameter has no verified category bindings.");
  }
  let matches = 0;
  for (const id of ids) {
    const binding = found.bindings.get(id);
    if (!binding) throw unverified("A declared parameter binding could not be found exactly.");
    const resolved = source.walker.walk(binding);
    const boundCategory = walkInteger(resolved, "ParamBinding", "m_categoryId");
    const kind = walkInteger(resolved, "ParamBinding", "m_elemOrSymbol");
    if (
      !resolved.exact ||
      walkInteger(resolved, "Element", "m_id") !== id ||
      walkInteger(resolved, "ParamBinding", "m_paramId") !== parameterId ||
      boundCategory === undefined ||
      (kind !== 1n && kind !== 2n)
    ) {
      throw unverified("A declared parameter binding could not be read exactly.");
    }
    if (boundCategory === category) {
      if (kind !== owner.kind) throw unverified("The parameter binding targets a different instance or type.");
      matches += 1;
    }
  }
  if (matches !== 1) throw unverified("The category has no unique applicable parameter binding.");
  return { walk, slot, definitionClass };
}

/** RvtIO's `Encode` for the definitions Reviter ports. */
function encode(definition: RecordWalk, slot: number, className: string, parameterId: bigint, value: string) {
  if (className === "ParamDefString") return { storage: "text" as const, bytes: encodeText(value), value: value as UserParameterValue };
  if (className === "ParamDefInt" || className === "ParamDefYesNo") {
    const min = className === "ParamDefYesNo" ? 0n : walkInteger(definition, "ParamDefInt", "m_lowBound", slot);
    const max = className === "ParamDefYesNo" ? 1n : walkInteger(definition, "ParamDefInt", "m_upBound", slot);
    if (min === undefined || max === undefined || min > max) throw unverified("The integer parameter's bounds could not be read exactly.");
    // .NET's invariant Int32 parse: optional sign, digits, surrounding white space.
    const text = value.trim();
    const parsed = /^[+-]?\d+$/.test(text) ? BigInt(text) : undefined;
    if (parsed === undefined || parsed < -0x80000000n || parsed > 0x7fffffffn || parsed < min || parsed > max) {
      throw new RvtWriteRefused("invalid-parameter-value", `Parameter ${parameterId}: An integer between ${min} and ${max} is required.`);
    }
    const bytes = new Uint8Array(4);
    new DataView(bytes.buffer).setInt32(0, Number(parsed), true);
    return { storage: "integer" as const, bytes, value: Number(parsed) as UserParameterValue };
  }
  throw new RvtWriteRefused(
    "unsupported-parameter",
    `Writing ${className} values has not been ported to Reviter; text, integer and Yes/No parameters are supported.`,
  );
}

function storePointer(walk: RecordWalk, storage: Storage): WalkCapture {
  const field = `m_p${STORE[storage].store}`;
  const pointers = walk.captures.filter((c) => c.atRoot && c.declaringClass === "Element" && c.field === field && c.kind === "pointer");
  if (!walk.exact || pointers.length !== 1) throw unverified("The root parameter store could not be read exactly.");
  return pointers[0]!;
}

function storeSlot(walk: RecordWalk, pointer: WalkCapture): number {
  const slot = pointer.queuePosition ?? -1;
  if (pointer.integer! <= 0n || slot < 0 || slot >= walk.queue.length || BigInt(walk.queue[slot]!) !== pointer.integer) {
    throw unverified("The root parameter store is ambiguous.");
  }
  return slot;
}

/** RvtIO's `StoreRow` and the row encoding `InsertValue` checks: `(m_paramId, m_value)` rows of this storage. */
function verifyStoreLayout(source: RvtWriteSource, storage: Storage): number {
  const { walker } = source;
  const storeTag = source.classIndex(STORE[storage].store);
  const rowTag = source.classIndex(STORE[storage].row);
  const store = walker.classes.get(storeTag);
  const row = walker.classes.get(rowTag);
  const set = storeTag >= 0 ? walker.storedFields(storeTag) : [];
  const fields = rowTag >= 0 ? walker.storedFields(rowTag) : [];
  const set0 = set[0]?.property;
  const reference = set0?.staticType;
  const idField = fields[0]?.property;
  const valueField = fields[1]?.property;
  const isElementId = (p: typeof idField) =>
    !!p && p.fieldType === 14 && p.itemMode === 0 && p.loadingMode === 0 && !!p.staticType &&
    (p.staticType.kind === "inline" || p.staticType.kind === "reference") && walker.className(p.staticType.index) === "ElementId";
  if (
    !store ||
    !row ||
    store.parent.kind === "inline" ||
    store.parent.kind === "reference" ||
    row.parent.kind === "inline" ||
    row.parent.kind === "reference" ||
    set.length !== 1 ||
    set0!.name !== "m_paramSet" ||
    set0!.fieldType !== 14 ||
    set0!.itemMode !== 5 ||
    set0!.loadingMode !== 0 ||
    !reference ||
    (reference.kind !== "inline" && reference.kind !== "reference") ||
    reference.index !== rowTag ||
    fields.length !== 2 ||
    idField!.name !== "m_paramId" ||
    valueField!.name !== "m_value" ||
    !(isElementId(idField) || (idField!.fieldType === 4 && idField!.itemMode === 0 && idField!.loadingMode === 0 && source.idWidth === 4)) ||
    (storage === "text"
      ? valueField!.fieldType !== 8 || valueField!.loadingMode !== 0 || ![0, 6].includes(valueField!.itemMode)
      : valueField!.fieldType !== 4 || valueField!.loadingMode !== 0 || valueField!.itemMode !== 0)
  ) {
    throw unverified("The parameter store layout could not be verified.");
  }
  return storeTag;
}

type Value = { id: WalkCapture; value: WalkCapture };

/** RvtIO's `FindValue`: the parameter's one row anywhere in the value sets, which must be in this storage's root store. */
function findValue(source: RvtWriteSource, walk: RecordWalk, parameterId: bigint, storage: Storage): Value | null {
  const index = walk.captures.findIndex(
    (c) => c.declaringClass.startsWith("ParamValue") && c.field === "m_paramId" && c.integer === parameterId,
  );
  if (index < 0) return null;
  const matches = walk.captures.filter(
    (c) => c.declaringClass.startsWith("ParamValue") && c.field === "m_paramId" && c.integer === parameterId,
  );
  const id = walk.captures[index]!;
  if (
    matches.length !== 1 ||
    id.queueIndex < 0 ||
    id.declaringClass !== STORE[storage].row ||
    id.queueIndex !== storeSlot(walk, storePointer(walk, storage))
  ) {
    throw unverified(`No unique stored value was found for parameter ${parameterId}.`);
  }
  verifyStoreLayout(source, storage);
  const value = walk.captures[index + 1];
  if (
    !value ||
    value.field !== "m_value" ||
    value.offset < 0 ||
    value.declaringClass !== STORE[storage].row ||
    value.queueIndex !== id.queueIndex ||
    value.kind !== STORE[storage].kind
  ) {
    throw unverified(`The stored value for parameter ${parameterId} does not match its definition.`);
  }
  return { id, value };
}

function valueLength(value: WalkCapture): number {
  return value.kind === "text" ? 4 + 2 * value.text!.length : 4;
}

/** RvtIO's `InsertValue`: a new row at its sorted place, or a new store where the element has none. */
function insertValue(source: RvtWriteSource, walk: RecordWalk, body: Uint8Array, parameterId: bigint, storage: Storage, bytes: Uint8Array) {
  const pointer = storePointer(walk, storage);
  const tag = verifyStoreLayout(source, storage);
  if (pointer.integer !== BigInt(tag) && pointer.integer !== 0n) throw unverified("The parameter store class could not be verified.");
  const row = new Uint8Array(source.idWidth + bytes.length);
  const view = new DataView(row.buffer);
  if (source.idWidth === 8) view.setBigInt64(0, parameterId, true);
  else view.setInt32(0, Number(parameterId), true);
  row.set(bytes, source.idWidth);
  const read = new DataView(body.buffer, body.byteOffset, body.byteLength);

  if (pointer.integer === 0n) {
    const position = pointer.queuePosition;
    if (pointer.offset < 0 || position === undefined || position > walk.queue.length || read.getUint32(pointer.offset, true) !== 0) {
      throw unverified("The empty parameter-store pointer could not be verified.");
    }
    const payload = new Uint8Array(4 + row.length);
    new DataView(payload.buffer).setUint32(0, 1, true);
    payload.set(row, 4);
    const start = position === walk.queue.length ? body.length : walk.queueStart[position]!;
    const handle = new Uint8Array(6);
    new DataView(handle.buffer).setUint32(0, 0xffffffff, true);
    new DataView(handle.buffer).setUint16(4, tag, true);
    return splice(splice(body, start, 0, payload), pointer.offset, 4, handle);
  }

  const slot = storeSlot(walk, pointer);
  const ids = walk.captures.filter((c) => c.queueIndex === slot && c.declaringClass === STORE[storage].row && c.field === "m_paramId");
  const countAt = walk.queueStart[slot]!;
  const endAt = slot + 1 === walk.queue.length ? body.length : walk.queueStart[slot + 1]!;
  if (
    read.getUint32(countAt, true) !== ids.length ||
    ids.some((c) => c.offset < countAt + 4 || c.offset >= endAt) ||
    ids.some((c, i) => i > 0 && ids[i - 1]!.integer! >= c.integer!)
  ) {
    throw unverified("The existing parameter rows are not uniquely sorted by ID.");
  }
  const next = ids.find((c) => c.integer! > parameterId);
  const updated = splice(body, next ? next.offset : endAt, 0, row);
  new DataView(updated.buffer).setUint32(countAt, ids.length + 1, true);
  return updated;
}

function storedValue(value: WalkCapture): UserParameterValue {
  return value.kind === "text" ? value.text! : Number(value.integer!);
}

/**
 * The stored value of a project or shared parameter on an element, or null
 * when it has none. Reading needs an exact walk and the definition's type,
 * not the checks a write makes.
 */
export function readUserParameter(file: Uint8Array, elementId: bigint, parameterId: bigint): UserParameterValue | null {
  const source = openRvtForWrite(file);
  const elementIds = elementTableIds(source);
  if (!elementIds.has(elementId)) throw new RvtWriteRefused("missing-element", `Element ${elementId} was not found in the element table.`);
  const found = scan(source, elementIds, elementId, parameterId);
  if (!found.definition) throw new RvtWriteRefused("missing-parameter-definition", `Parameter definition ${parameterId} was not found.`);
  const { walk: definition, slot } = readDefinitionForRead(source, found.definition, parameterId);
  const className = source.walker.className(definition.queue[slot]!);
  const storage: Storage | undefined =
    className === "ParamDefString" ? "text" : className === "ParamDefInt" || className === "ParamDefYesNo" ? "integer" : undefined;
  if (!storage) throw new RvtWriteRefused("unsupported-parameter", `Reading ${className} values has not been ported to Reviter.`);
  const walk = source.walker.walk(found.body);
  if (!walk.exact || walkInteger(walk, "Element", "m_id") !== elementId) throw unverified("The element record could not be read exactly.");
  const value = findValue(source, walk, parameterId, storage);
  return value ? storedValue(value.value) : null;
}

/** {@link readDefinition} without the read-only refusal a write makes. */
function readDefinitionForRead(source: RvtWriteSource, body: Uint8Array, parameterId: bigint) {
  try {
    return readDefinition(source, body, parameterId);
  } catch (error) {
    if (!(error instanceof RvtWriteRefused) || error.code !== "read-only-parameter") throw error;
    const walk = source.walker.walk(body);
    const kind = walkInteger(walk, "ParamElem", "m_pParamDef");
    return { walk, slot: walk.queue.findIndex((tag) => BigInt(tag) === kind) };
  }
}

/**
 * A copy of the RVT file with a project or shared parameter set on one
 * element. Only the element's partition changes; the result is read back
 * before it is returned.
 */
export function setUserParameter(file: Uint8Array, elementId: bigint, parameterId: bigint, value: string): UserParameterWriteResult {
  if (parameterId <= 0n) {
    throw new RvtWriteRefused("unsupported-parameter", "Built-in parameters are written by their own writers; a user parameter id is positive.");
  }
  validateText(value);
  const source = openRvtForWrite(file);
  const { walker } = source;
  const elementIds = elementTableIds(source);
  if (!elementIds.has(elementId)) throw new RvtWriteRefused("missing-element", `Element ${elementId} was not found in the element table.`);
  if (!elementIds.has(parameterId)) {
    throw new RvtWriteRefused("missing-parameter-definition", `Parameter definition ${parameterId} was not found in the element table.`);
  }
  const found = scan(source, elementIds, elementId, parameterId);
  const ownerClass = walker.className(recordClass(found.body)) ?? "record of unknown class";
  if (ownerClass === "ParamElemGlobal") {
    if (elementId !== parameterId) {
      throw new RvtWriteRefused("unsupported-parameter-owner", "Use the global parameter's element ID for both IDs.");
    }
    throw new RvtWriteRefused("unsupported-parameter", "Writing global parameter values has not been ported to Reviter.");
  }
  const walk = walker.walk(found.body);
  if (!walk.exact || !walk.captures.some((c) => c.atRoot && c.declaringClass === "Element" && c.field === "m_id" && c.integer === elementId)) {
    throw unverified("The element record could not be read exactly.");
  }
  if (walk.queue.some((tag) => walker.isA(tag, "GroupMembership"))) {
    throw unverified("The element has a group membership that has not been verified for writing.");
  }
  verifyElementParameter(source, elementIds, found.globals, walk, parameterId);

  const loadedFamily = ownerClass === "FamilyInstance" || ownerClass === "FamilySymbol";
  if (loadedFamily) {
    const definitionClass = found.definition && found.definition.length >= 2 ? walker.className(recordClass(found.definition)) : undefined;
    const projectBinding =
      (definitionClass === "ParamElemExternal" || definitionClass === "ParamElemProject") &&
      (() => {
        const root = walker.walk(found.definition!, { rootOnly: true });
        const { count } = bindingIds(root);
        return root.rootRead && count !== undefined && count > 0n;
      })();
    const derivedType = ownerClass === "FamilySymbol" && (walkInteger(walk, "FamilySymbol", "m_masterId") ?? 0n) > 0n;
    if (!projectBinding && !derivedType) {
      throw new RvtWriteRefused(
        "unsupported-parameter",
        "Values of parameters declared in the loaded family have not been ported to Reviter; the parameter must be bound in the project.",
      );
    }
  }
  const bound = readBoundDefinition(source, ownerClass, found.category, found, parameterId);
  const definitionType = walker.className(bound.walk.queue[bound.slot]!) ?? "unknown definition";
  if (definitionType === "ParamDefFamType") {
    throw new RvtWriteRefused("unsupported-parameter", "Writing family type references has not been ported to Reviter.");
  }
  const encoded = encode(bound.walk, bound.slot, definitionType, parameterId, value);
  if (loadedFamily) {
    verifyLocalValueEdit(
      source,
      { category: found.category, elementIds },
      elementId,
      walk,
      parameterId,
      ownerClass === "FamilyInstance",
      (other) => void findValue(source, other, parameterId, encoded.storage),
    );
  }

  const original = findValue(source, walk, parameterId, encoded.storage);
  const base = {
    release: source.release,
    elementId,
    parameterId,
    partition: found.partition,
    definition: definitionType,
    previous: original ? storedValue(original.value) : null,
    value: encoded.value,
  };
  let body: Uint8Array;
  if (original) {
    const length = valueLength(original.value);
    const current = found.body.subarray(original.value.offset, original.value.offset + length);
    if (current.length === encoded.bytes.length && current.every((byte, i) => byte === encoded.bytes[i])) {
      return { ...base, bytes: file.slice(), changedStreams: [] };
    }
    body = splice(found.body, original.value.offset, length, encoded.bytes);
  } else {
    if (walk.emptyEntityAt >= 0) throw unverified("The first value requires a verified main-model element and parameter store.");
    body = insertValue(source, walk, found.body, parameterId, encoded.storage, encoded.bytes);
  }
  const check = walker.walk(body);
  const back = check.exact ? findValue(source, check, parameterId, encoded.storage) : null;
  if (
    !back ||
    (original && back.value.offset !== original.value.offset) ||
    back.value.offset > body.length - encoded.bytes.length ||
    !encoded.bytes.every((byte, i) => body[back.value.offset + i] === byte)
  ) {
    throw unverified("The updated parameter could not be read back.");
  }
  const partition = editPartition(readCfbStream(file, found.partition, source.layout), source.tags, source.idWidth, [
    { block: 0, channel: 102, owner: elementId, body },
  ]);
  const replacements = new Map([[found.partition, partition]]);
  const bytes = patchCompoundFile(file, replacements);
  verifyPatchedCompoundFile(file, bytes, replacements);
  if (readUserParameter(bytes, elementId, parameterId) !== encoded.value) throw unverified("The written file does not read back the new value.");
  return { ...base, bytes, changedStreams: [found.partition] };
}
