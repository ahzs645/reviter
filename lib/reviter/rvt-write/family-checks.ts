/**
 * The loaded-family checks of RvtIO's `LoadedFamilyParameterWriter` (MIT,
 * copyright (c) 2026 mahach666; see THIRD-PARTY-NOTICES.md), shared by the
 * writers that edit values on family instances and types.
 */

import { unverified } from "./element-checks.ts";
import type { RecordWalk, WalkCapture } from "./record-walker.ts";
import { recordClass, RvtWriteRefused, scanProjectRecords, walkInteger, type RvtWriteSource } from "./source.ts";

export const NAMED_FIELDS = ["m_str", "m_oExpression", "m_value", "m_elemId", "m_paramId", "m_int", "m_instance", "m_reporting"];
const FORMULA_CLASSES = new Set(["ParameterExpression", "CalculatedParameterExpression", "FormulaTokenParameter"]);

/** What the family checks need to know of the element. */
export type FamilyContext = {
  /** The category the element's main-model header states. */
  category: bigint | undefined;
  elementIds: ReadonlySet<bigint>;
};

/**
 * Reads the parameter's value in a type's value sets, throwing when it is
 * ambiguous: RvtIO's `FindValue` for the storage being written.
 */
export type ValueProbe = (walk: RecordWalk) => void;

/** One `NamedParam` row of a `FamilyParams` store, fields in {@link NAMED_FIELDS} order. */
export type NamedRow = WalkCapture[];

/**
 * RvtIO's `LoadedFamilyParameterWriter.ReadStore`: the `NamedParam` rows of
 * the `FamilyParams` store the root pointer `declaring.field` owns.
 */
export function familyStore(source: RvtWriteSource, walk: RecordWalk, declaring: string, field: string): NamedRow[] {
  const { walker } = source;
  const tag = walkInteger(walk, declaring, field);
  const slots = walk.queue.flatMap((queued, index) => (BigInt(queued) === tag ? [index] : []));
  if (!walk.exact || tag === undefined || walker.className(Number(tag)) !== "FamilyParams" || slots.length !== 1) {
    throw unverified("The element's own FamilyParams store could not be read exactly.");
  }
  const items = walk.captures.filter((c) => c.queueIndex === slots[0]);
  const counts = items.filter((c) => c.count && c.declaringClass === "FamilyParams" && c.field === "m_params");
  if (counts.length !== 1) throw unverified("The FamilyParams array count could not be read exactly.");
  const fields = items.filter((c) => c.declaringClass === "NamedParam" && NAMED_FIELDS.includes(c.field));
  if (fields.length !== Number(counts[0]!.integer) * NAMED_FIELDS.length) {
    throw unverified("The NamedParam records could not be identified exactly.");
  }
  const rows: NamedRow[] = [];
  for (let i = 0; i < fields.length; i += NAMED_FIELDS.length) {
    const row = fields.slice(i, i + NAMED_FIELDS.length);
    if (row.some((c, k) => c.field !== NAMED_FIELDS[k])) throw unverified("The NamedParam layout could not be verified.");
    rows.push(row);
  }
  return rows;
}

/** RvtIO's `FindRow` for a type-scope (mode 0) value that is neither a formula nor reporting. */
export function namedRow(rows: NamedRow[], parameterId: bigint, required: boolean): NamedRow | null {
  const matches = rows.filter((row) => row[4]!.integer === parameterId);
  if (!matches.length && !required) return null;
  if (!matches.length) throw unverified("The element has no unique locally stored family parameter value.");
  if (matches.length !== 1 || matches[0]![6]!.integer !== 0n) {
    throw unverified("The stored family parameter does not match its instance or type scope.");
  }
  if (matches[0]![1]!.integer !== 0n || matches[0]![7]!.integer !== 0n) {
    throw unverified("The family parameter has a saved expression or is reporting.");
  }
  return matches[0]!;
}

/** Where a named row keeps its text: RvtIO's `Location` for string storage. */
export function namedText(row: NamedRow): { offset: number; length: number; text: string } {
  const value = row[0]!;
  if (value.kind !== "text" || value.text === undefined || value.offset < 0) {
    throw unverified("The family parameter value does not match its definition.");
  }
  return { offset: value.offset, length: 4 + 2 * value.text.length, text: value.text };
}

/** A text identity row: no element id, integer or number besides the text. */
export function hasIdentityStorage(row: NamedRow): boolean {
  return row[3]!.integer === -1n && row[5]!.integer === 0n && row[2]!.real === 0;
}

/** RvtIO's `CheckFormulaDependencies`. */
export function checkFormulaDependencies(walk: RecordWalk, parameterId: bigint): void {
  if (walk.captures.some((c) => FORMULA_CLASSES.has(c.declaringClass) && c.field === "m_paramId" && c.integer === parameterId)) {
    throw unverified("The parameter is used by a saved family formula.");
  }
}

/** Parameter id references outside the value sets: RvtIO's `CountLocalReferences`. */
export function localReferences(walk: RecordWalk, parameterId: bigint): number {
  return walk.captures.filter((c) => c.field === "m_paramId" && c.integer === parameterId && !c.declaringClass.startsWith("ParamValue")).length;
}

/** RvtIO's `VerifyLocalStore`. */
export function verifyLocalStore(walk: RecordWalk, parameterId: bigint): void {
  if (!walk.exact || walk.emptyEntityAt >= 0 || localReferences(walk, parameterId) !== 0) {
    throw unverified("A family element has an unverified parameter store.");
  }
}

export type SymbolRecord = { partition: string; id: bigint; body: Uint8Array; root: RecordWalk };

export type Ownership = {
  family: RecordWalk;
  familyId: bigint;
  display: SymbolRecord;
  /** The master symbol and the symbols derived from it; null where a symbol had more than one record. */
  symbols: Map<bigint, SymbolRecord | null>;
  /** Every symbol some other symbol names as its master. */
  masterIds: Set<bigint>;
};

/**
 * RvtIO's `LoadedFamilyParameterWriter.ReadOwnership`: the element is a
 * top-level instance or a primary or derived type, its master and effective
 * types and its loaded family are unique, and the family is not in place and
 * has the element's category.
 */
export function readOwnership(source: RvtWriteSource, located: FamilyContext, elementId: bigint, walk: RecordWalk, instance: boolean): Ownership {
  const { walker } = source;
  const category = located.category;
  if (category === undefined || category >= -1n || (instance && walkInteger(walk, "FamilyInstance", "m_superInstanceId") !== -1n)) {
    throw unverified("A main-model, top-level family element could not be verified.");
  }
  let masterId: bigint;
  let displayId: bigint;
  if (instance) {
    masterId = walkInteger(walk, "FamilyInstance", "m_masterSymbolId") ?? -1n;
    const symbolIds = walk.captures.filter(
      (c) => c.declaringClass === "InstInfoBase" && c.field === "m_symbolId" && c.queueIndex >= 0 &&
        walker.isA(walk.queue[c.queueIndex]!, "InstanceInfo"),
    );
    displayId = symbolIds.length === 1 ? symbolIds[0]!.integer! : -1n;
  } else {
    const master = walkInteger(walk, "FamilySymbol", "m_masterId");
    masterId = master === -1n ? elementId : master !== undefined && master > 0n ? master : -1n;
    displayId = elementId;
  }
  if (
    masterId <= 0n ||
    displayId <= 0n ||
    !located.elementIds.has(masterId) ||
    !located.elementIds.has(displayId) ||
    (!instance && walkInteger(walk, "FamilySymbol", "m_ownerInstanceId") !== -1n)
  ) {
    throw unverified("The family element's master and effective symbols could not be verified.");
  }

  const familyTag = source.classIndex("Family");
  const symbolTag = source.classIndex("FamilySymbol");
  const families = new Map<bigint, Uint8Array | null>();
  const symbols = new Map<bigint, SymbolRecord | null>();
  const masterIds = new Set<bigint>();
  scanProjectRecords(source, (partition, record) => {
    if (record.channel !== 102 || record.body.length < 2 || !located.elementIds.has(record.owner)) return;
    const tag = recordClass(record.body);
    const id = record.owner;
    if (tag === familyTag) {
      families.set(id, families.has(id) ? null : record.body);
      return;
    }
    if (tag !== symbolTag || (instance && id !== masterId && id !== displayId)) return;
    const root = walker.walk(record.body, { rootOnly: true });
    const master = walkInteger(root, "FamilySymbol", "m_masterId");
    if (!root.rootRead || walkInteger(root, "Element", "m_id") !== id || master === undefined) {
      throw unverified("A family symbol's master link could not be read exactly.");
    }
    if (master > 0n) masterIds.add(master);
    if (id === masterId || id === displayId || master === masterId) {
      symbols.set(id, symbols.has(id) ? null : { partition, id, body: record.body, root });
    }
  });
  const master = symbols.get(masterId);
  const display = symbols.get(displayId);
  const familyId = master ? walkInteger(master.root, "FamilySymbol", "m_familyId") : undefined;
  const familyBody = familyId === undefined ? undefined : families.get(familyId);
  if (
    !master ||
    walkInteger(master.root, "FamilySymbol", "m_masterId") !== -1n ||
    walkInteger(master.root, "FamilySymbol", "m_ownerInstanceId") !== -1n ||
    familyId === undefined ||
    !familyBody ||
    !display ||
    walkInteger(display.root, "FamilySymbol", "m_familyId") !== familyId ||
    (displayId !== masterId && walkInteger(display.root, "FamilySymbol", "m_masterId") !== masterId)
  ) {
    throw unverified("The active family and its symbols could not be identified uniquely.");
  }
  const family = walker.walk(familyBody);
  if (
    !family.exact ||
    walkInteger(family, "Element", "m_id") !== familyId ||
    walkInteger(family, "FamilyBase", "m_inPlace") !== 0n ||
    walkInteger(family, "FamilyBase", "m_categoryId") !== category
  ) {
    throw unverified("The loaded family's ownership or category could not be verified.");
  }
  return { family, familyId, display, symbols, masterIds };
}

/**
 * RvtIO's `VerifyLocalSymbolStores`: the addressed type and every type
 * derived from its master keep the parameter only in their value sets.
 */
export function verifyLocalSymbolStores(
  source: RvtWriteSource,
  elementId: bigint,
  walk: RecordWalk,
  ownership: Ownership,
  parameterId: bigint,
  probe: ValueProbe,
): void {
  const { display, symbols, masterIds } = ownership;
  const linked = walkInteger(display.root, "FamilySymbol", "m_masterId");
  const masterId = linked !== undefined && linked > 0n ? linked : display.id;
  const familyId = walkInteger(display.root, "FamilySymbol", "m_familyId");
  for (const [id, symbol] of symbols) {
    const primary = id === masterId;
    if (primary && id !== elementId) continue;
    if (
      !symbol ||
      (!primary &&
        (masterIds.has(id) ||
          walkInteger(symbol.root, "FamilySymbol", "m_familyId") !== familyId ||
          walkInteger(symbol.root, "FamilySymbol", "m_ownerInstanceId") !== -1n))
    ) {
      throw unverified("A derived family symbol could not be verified for editing.");
    }
    const symbolWalk = id === elementId ? walk : source.walker.walk(symbol.body);
    verifyLocalStore(symbolWalk, parameterId);
    probe(symbolWalk);
  }
}

/**
 * RvtIO's `LoadedFamilyParameterWriter.VerifyLocalValueEdit` for a built-in
 * text parameter: the family does not declare its own value for the
 * parameter, and the instance, or the type and the types derived from its
 * master, store it only in their value sets.
 */
export function verifyLocalValueEdit(
  source: RvtWriteSource,
  located: FamilyContext,
  elementId: bigint,
  walk: RecordWalk,
  parameterId: bigint,
  instance: boolean,
  probe: ValueProbe,
): void {
  const ownership = readOwnership(source, located, elementId, walk, instance);
  if (ownership.family.emptyEntityAt >= 0) throw unverified("The loaded family declarations could not be read exactly.");
  if (familyStore(source, ownership.family, "FamilyBase", "m_familyParams").some((row) => row[4]!.integer === parameterId)) {
    if (parameterId <= 0n) throw unverified("The built-in parameter also has a value in the family store.");
    throw new RvtWriteRefused("unsupported-parameter", "This edit requires a parameter value separate from the loaded family declaration.");
  }
  if (instance) verifyLocalStore(walk, parameterId);
  else verifyLocalSymbolStores(source, elementId, walk, ownership, parameterId, probe);
}
