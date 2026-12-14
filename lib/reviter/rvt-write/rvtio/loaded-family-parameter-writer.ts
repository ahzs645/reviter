/**
 * Values of parameters on loaded family instances and types: parameters the loaded family declares itself
 * (`FamilyParams` stores, with formula recalculation), type identity fields stored in those stores, and the checks
 * that a value set edit on a family element touches nothing the family declares.
 *
 * Port of RvtIO `src/RvtIO/Writing/LoadedFamilyParameterWriter.cs` (MIT, copyright (c) 2026 mahach666; see
 * THIRD-PARTY-NOTICES.md). Everything is ported.
 */

import { RvtWriteRefused } from "../source.ts";
import type { PartitionTags } from "../partition-stream.ts";
import { StorageType, UnitType } from "./built-ins.ts";
import * as FamilyFormulaPropagation from "./family-formula-propagation.ts";
import { FormulaParameterStorage } from "./formula-parameter-storage.ts";
import * as GlobalParameterWriter from "./global-parameter-writer.ts";
import * as ParameterFormulaEvaluator from "./parameter-formula-evaluator.ts";
import * as ParameterMeasurement from "./parameter-measurement.ts";
import * as ParameterWriter from "./parameter-writer.ts";
import type { ProjectFamilyReference } from "./project-family-reference.ts";
import type { RvtRoot } from "./root.ts";
import type { SchemaClass, SchemaField } from "./tf-schema.ts";
import * as UserParameterWriter from "./user-parameter-writer.ts";
import { ALL_ITEMS_KEY_PREFIX, CaptureKind, type Capture, type Walk, type WideBlockWalker } from "./wide-block-walker.ts";

const { integer } = UserParameterWriter;
const unverified = ParameterWriter.unverified;

type StorageTypeValue = (typeof StorageType)[keyof typeof StorageType];
type UnitTypeValue = (typeof UnitType)[keyof typeof UnitType];
type Encoded = { storage: StorageTypeValue; replacement: Uint8Array; quantity: UnitTypeValue | null };

const TRIVIAL_IDS = ALL_ITEMS_KEY_PREFIX + "trivial";
export const NAMED_FIELDS = ["m_str", "m_oExpression", "m_value", "m_elemId", "m_paramId", "m_int", "m_instance", "m_reporting"];

type ProjectRecord = { partition: number; id: bigint; body: Uint8Array; classId: number; walk: Walk };
type FormulaSymbol = { record: ProjectRecord; values: FamilyStore };
type ValueEdit = { id: bigint; storage: StorageTypeValue; bytes: Uint8Array; mode: number };

/** One `NamedParam` row: its eight captured fields in {@link NAMED_FIELDS} order. */
export class NamedValue {
  readonly fields: Capture[];
  constructor(fields: Capture[]) {
    this.fields = fields;
  }
  get id(): bigint {
    return this.fields[4]!.integer;
  }
  get instance(): bigint {
    return this.fields[6]!.integer;
  }
  get isDriven(): boolean {
    return this.fields[1]!.integer !== 0n || this.fields[7]!.integer !== 0n;
  }
  value(storage: StorageTypeValue): Capture {
    const index = storage === StorageType.String ? 0 : storage === StorageType.Double ? 2 : storage === StorageType.ElementId ? 3 : 5;
    return this.fields[index]!;
  }
}

export type FamilyStore = { countOffset: number; rows: NamedValue[] };

const equalBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((value, i) => value === b[i]);
const span = (bytes: Uint8Array, at: { offset: number; length: number }): Uint8Array => bytes.subarray(at.offset, at.offset + at.length);
const readDouble = (bytes: Uint8Array, offset = 0): number =>
  new DataView(bytes.buffer, bytes.byteOffset + offset, 8).getFloat64(0, true);
const readU16 = (bytes: Uint8Array): number => bytes[0]! | (bytes[1]! << 8);
const isSubnormal = (value: number): boolean => value !== 0 && Number.isFinite(value) && Math.abs(value) < 2.2250738585072014e-308;
const sameValue = (a: ParameterFormulaEvaluator.Value, b: ParameterFormulaEvaluator.Value): boolean =>
  Object.is(a.number, b.number) || a.number === b.number
    ? a.unit === b.unit && a.kind === b.kind && (a.text ?? null) === (b.text ?? null)
    : false;
const sameLinear = (a: ParameterFormulaEvaluator.Linear, b: ParameterFormulaEvaluator.Linear): boolean =>
  a.inputId === b.inputId && (a.scale === b.scale || (Number.isNaN(a.scale) && Number.isNaN(b.scale)))
  && sameValue(a.offset, b.offset) && a.exactScaling === b.exactScaling;

export function captureKey(declaring: SchemaClass, field: SchemaField): string | null {
  const d = declaring.name;
  const f = field.name;
  if (d === "FamilyBase" && f === "m_trivialParamIds") return TRIVIAL_IDS;
  if ((d === "FamilyBase" && (f === "m_familyParams" || f === "m_inPlace" || f === "m_categoryId" || f === "m_name"))
    || (d === "FamilyInstance" && (f === "m_pInstParams" || f === "m_masterSymbolId" || f === "m_superInstanceId"))
    || (d === "FamilySymbol" && (f === "m_pParams" || f === "m_familyId" || f === "m_masterId" || f === "m_ownerInstanceId"))
    || (d === "FamilyParams" && f === "m_params")
    || (d === "ParamElemFamily" && f === "m_instanceParam")
    || (d === "InstInfoBase" && f === "m_symbolId")) return d + "." + f;
  if ((d === "ParameterExpression" || d === "CalculatedParameterExpression" || d === "FormulaTokenParameter") && f === "m_paramId") {
    return "formula-reference";
  }
  if (d === "NamedParam" && NAMED_FIELDS.includes(f)) return f;
  return null;
}

export function plan(
  root: RvtRoot, tags: PartitionTags, idWidth: number, walker: WideBlockWalker, elementIds: ReadonlySet<bigint>,
  globals: ReadonlySet<bigint>, category: number | null,
  definition: Uint8Array | null, edit: ParameterWriter.Edit, material: bigint | null, reference: Walk | null,
  projectReference: ProjectFamilyReference | null,
  partition: number, body: Uint8Array, walk: Walk,
  pending: ParameterWriter.Pending, instance: boolean, driven: GlobalParameterWriter.PropertyValue | null = null,
): ParameterWriter.PlanResult | null {
  if (definition === null || definition.length < 2) throw unverified("The family parameter definition record was not found.");
  const definitionClass = walker.class(readU16(definition))?.name ?? null;
  if (definitionClass !== "ParamElemFamily" && definitionClass !== "ParamElemExternal") {
    throw new RvtWriteRefused("unsupported-parameter", "The definition is outside the loaded family parameter scope.");
  }
  const { walk: def, slot } = UserParameterWriter.readDefinition(walker, definition, edit);
  const mode = instance ? 1 : 0;
  if ((definitionClass === "ParamElemFamily" && integer(def, "ParamElemFamily.m_instanceParam") !== BigInt(mode))
    || (definitionClass === "ParamElemExternal" && integer(def, ALL_ITEMS_KEY_PREFIX + "bindings#") !== 0n)) {
    throw unverified("The definition belongs to a different parameter scope.");
  }
  const familyTypeReference = walker.class(def.queue[slot]!)?.name === "ParamDefFamType";
  const encoded: Encoded | null = driven !== null
    ? prepareDriven(driven)
    : familyTypeReference ? null : UserParameterWriter.encode(walker, def, slot, edit, idWidth, material, false, true);
  if (!instance && integer(walk, "FamilySymbol.m_masterId") !== -1n) {
    throw unverified("The family element's master and effective symbols could not be verified.");
  }
  const { family: familyWalk, display, symbols, masterIds } = readOwnership(root, tags, idWidth, walker, elementIds,
    category, edit.elementId, walk, pending, instance);
  const owner: ProjectRecord = { partition, id: edit.elementId, body, classId: readU16(body), walk };
  const declaration = readStore(walker, familyWalk, "FamilyBase.m_familyParams");
  const declared = FamilyFormulaPropagation.findFormulaRow(declaration, edit.parameterId);
  const inverse = !instance && declared.fields[1]!.integer !== 0n;
  if (inverse && driven !== null) throw unverified("A global parameter cannot update a calculated family property directly.");
  if (!inverse) findRow(declaration, edit.parameterId, mode);
  const trivial = familyWalk.captures.filter((c) => c.atRoot && c.key.startsWith(TRIVIAL_IDS + "@"));
  if (integer(familyWalk, TRIVIAL_IDS + "#") !== BigInt(trivial.length)
    || trivial.filter((c) => c.integer === edit.parameterId).length !== 1) {
    throw unverified("The family does not classify this parameter as independent of geometry.");
  }

  if (familyTypeReference) {
    if (integer(display.walk, "FamilySymbol.m_ownerInstanceId") !== -1n) {
      throw unverified("The effective family symbol is outside the verified family type reference scope.");
    }
    const independentType = !instance && definitionClass === "ParamElemFamily" && !inverse
      && !usesFormula(familyWalk) && !usesFormula(walk);
    UserParameterWriter.verifyFamilyReferenceOwner(familyWalk, reference, projectReference, edit, independentType);
  }
  const { storage, replacement, quantity } = encoded
    ?? UserParameterWriter.encodeFamilyTypeReference(def, slot, edit, idWidth, material, reference, projectReference);
  const records: ParameterWriter.RvtPartitionRecordEdit[] = [];
  const pointer = instance ? "FamilyInstance.m_pInstParams" : "FamilySymbol.m_pParams";
  // Revit writes the instance flag on the family declaration, but clears it in the instance override store.
  const store = readStore(walker, walk, pointer);
  const storedRow = inverse ? null : findRow(store, edit.parameterId, 0, !instance || driven !== null);
  if (driven !== null) {
    const saved = location(storedRow!, storage, idWidth);
    if (!equalBytes(span(body, saved), driven.previous)) {
      throw unverified("The controlled family property disagrees with the saved global value.");
    }
    verifySeparateNamedValue(walk, edit.parameterId);
  }
  const displayWalk = instance ? walker.run(display.body, 0, display.body.length, display.classId) : walk;
  if (!inverse && (quantity === UnitType.UT_Currency || ParameterMeasurement.isAdditionalSpec(quantity))) {
    const effectiveRow = storedRow ?? findRow(readStore(walker, displayWalk, "FamilySymbol.m_pParams"), edit.parameterId, 1)!;
    const effectiveBody = storedRow === null ? display.body : body;
    const effectiveValue = location(effectiveRow, storage, idWidth);
    ParameterFormulaEvaluator.verifyStableChange(readDouble(effectiveBody, effectiveValue.offset), readDouble(replacement));
  }
  if (familyTypeReference) {
    verifySeparateNamedValue(walk, edit.parameterId);
    if (displayWalk !== walk) verifySeparateNamedValue(displayWalk, edit.parameterId);
  }
  if (instance) {
    GlobalParameterWriter.verifyElementParameter(walker, displayWalk, idWidth, elementIds, globals, edit.parameterId);
    checkFormulaDependencies(walk, edit.parameterId);
  }
  if (inverse || usesFormula(familyWalk) || usesFormula(displayWalk)) return planFormula();
  if (storedRow === null) {
    const inherited = findRow(readStore(walker, displayWalk, "FamilySymbol.m_pParams"), edit.parameterId, 1)!;
    const inheritedValue = location(inherited, storage, idWidth);
    if (equalBytes(span(display.body, inheritedValue), replacement)) return null;

    // An undriven NamedParam has no deferred payload. Its first and last fields delimit the inline row.
    const rowStart = inherited.fields[0]!.valueOffset;
    const rowEnd = inherited.fields[7]!.valueOffset + 1;
    const flag = inherited.fields[6]!.valueOffset;
    if (rowStart < 0 || flag < rowStart || flag >= rowEnd || inheritedValue.offset + inheritedValue.length > flag) {
      throw unverified("The inherited parameter does not have a verified inline layout.");
    }
    let row: Uint8Array = display.body.slice(rowStart, rowEnd);
    row[flag - rowStart] = 0;
    row = ParameterWriter.replaceValue(row, inheritedValue.offset - rowStart, inheritedValue.length, replacement);
    const updated = insertNamedParam(body, store, row);
    verifyUpdated(updated, owner.classId);
    return ParameterWriter.planResult([ParameterWriter.recordEdit(partition, 102, edit.elementId, updated)], null);
  }
  const original = location(storedRow, storage, idWidth);
  const originalBytes = span(body, original);
  addReplacement(owner, original);
  if (!instance) {
    const familyId = integer(familyWalk, "m_id");
    for (const [id, symbol] of symbols) {
      if (id === edit.elementId) continue;
      if (symbol === null || masterIds.has(id) || integer(symbol.walk, "FamilySymbol.m_familyId") !== familyId
        || (familyTypeReference && integer(symbol.walk, "FamilySymbol.m_ownerInstanceId") !== -1n)) {
        throw unverified("A derived family symbol could not be verified.");
      }
      const full = walker.run(symbol.body, 0, symbol.body.length, symbol.classId);
      GlobalParameterWriter.verifyElementParameter(walker, full, idWidth, elementIds, globals, edit.parameterId);
      if (driven !== null || familyTypeReference) verifySeparateNamedValue(full, edit.parameterId);
      checkFormulaDependencies(full, edit.parameterId);
      if (driven !== null) continue;
      const stored = location(findRow(readStore(walker, full, pointer), edit.parameterId, 0)!, storage, idWidth);
      if (!equalBytes(span(symbol.body, stored), originalBytes)) {
        throw unverified("The parameter value of a derived symbol disagrees with its master.");
      }
      addReplacement(symbol, stored);
    }
  }
  return records.length === 0 ? null : ParameterWriter.planResult(records, null);

  function prepareDriven(value: GlobalParameterWriter.PropertyValue): Encoded {
    const format = FormulaParameterStorage.read(walker, def, slot, true);
    value.verifyFormat(format, true);
    return { storage: format.storage, replacement: value.replacement, quantity: format.unit };
  }

  function verifySeparateNamedValue(record: Walk, id: bigint): void {
    if (record.captures.some((field) => field.field === "m_paramId" && field.integer === id
      && field.declaringClass.startsWith("ParamValue"))) {
      throw unverified("The named family property has a competing typed store.");
    }
  }

  function addReplacement(record: ProjectRecord, value: { offset: number; length: number }): void {
    if (equalBytes(span(record.body, value), replacement)) return;
    const updated = ParameterWriter.replaceValue(record.body, value.offset, value.length, replacement);
    verifyUpdated(updated, record.classId);
    records.push(ParameterWriter.recordEdit(record.partition, 102, record.id, updated));
  }

  function verifyUpdated(updated: Uint8Array, classId: number): void {
    const readBack = location(findRow(readStore(walker, walker.run(updated, 0, updated.length, classId), pointer),
      edit.parameterId, 0)!, storage, idWidth);
    if (!equalBytes(span(updated, readBack), replacement)) throw unverified("The updated family parameter could not be read back.");
  }

  function usesFormula(value: Walk): boolean {
    return value.captures.some((c) => c.key === "formula-reference" && c.integer === edit.parameterId);
  }

  function planFormula(): ParameterWriter.PlanResult | null {
    const familyId = integer(familyWalk, "m_id");
    const declaredDependencies = FamilyFormulaPropagation.dependencies(familyWalk, declaration);
    if (!inverse && usesFormula(familyWalk) && !declaredDependencies.has(edit.parameterId)) {
      throw unverified("The loaded family formula input is referenced outside its declared formulas.");
    }
    const independent = new Set(trivial.map((c) => c.integer));
    const ids = new Set(declaration.rows.filter((row) => row.id > 0n).map((row) => row.id));
    const definitions = new Map<bigint, Uint8Array>();
    ParameterWriter.scanPartitions(root, tags, idWidth, (_number, record) => {
      if (record.block === 0 && record.channel === 102 && ids.has(record.owner)) {
        if (definitions.has(record.owner)) throw unverified("A formula parameter has more than one project definition.");
        definitions.set(record.owner, record.body.slice());
      }
    }, pending);
    const formats = new Map<bigint, FormulaParameterStorage>();
    let input: ValueEdit = { id: edit.parameterId, storage, bytes: replacement, mode };
    let equation: ParameterFormulaEvaluator.Linear | null = null;
    if (inverse) {
      equation = readEquation(familyWalk, declaration);
      if (!sameLinear(readEquation(walk, store), equation)) {
        throw unverified("The loaded type formula disagrees with its family declaration.");
      }
      const resultFormat = readFormat(edit.parameterId);
      const requested = resultFormat.decode(replacement);
      const formula = equation;
      const inputFormat = readFormat(formula.inputId);
      if (formula.scale === 0 || requested.kind !== ParameterFormulaEvaluator.ValueKind.Number
        || requested.unit !== formula.offset.unit) {
        throw unverified("The requested formula result does not have a verified inverse.");
      }
      findRow(declaration, formula.inputId, 0);
      const outputLocation = location(FamilyFormulaPropagation.findFormulaRow(store, edit.parameterId), resultFormat.storage, idWidth);
      const inputLocation = location(findRow(store, formula.inputId, 0)!, inputFormat.storage, idWidth);
      const unchangedResult = equalBytes(span(body, outputLocation), replacement);
      const solved = unchangedResult ? inputFormat.decode(span(body, inputLocation)).number
        : (requested.number - formula.offset.number) / formula.scale;
      if (inputFormat.storage === StorageType.Double && (!formula.exactScaling || inputFormat.unit !== resultFormat.unit
        || (solved === 0 && requested.number !== 0) || isSubnormal(solved) || isSubnormal(requested.number))) {
        throw unverified("The real-valued inverse does not have verified exact scaling.");
      }
      if (!Number.isFinite(solved)) {
        throw new RvtWriteRefused("invalid-parameter-value", "The formula inverse does not produce a finite input.");
      }
      const inputBytes = inputFormat.encode(ParameterFormulaEvaluator.value(solved, inputFormat.formulaUnit));
      input = { id: formula.inputId, storage: inputFormat.storage, bytes: inputBytes, mode: 0 };
    }
    if (instance) {
      verifyFormulaRecord(walk, edit.elementId);
      verifyFormulaRecord(displayWalk, display.id);
      const displayOwner = integer(displayWalk, "FamilySymbol.m_ownerInstanceId");
      if (displayOwner === null || (displayOwner !== -1n && displayOwner !== edit.elementId)) {
        throw unverified("The effective formula symbol belongs to another instance.");
      }
      const symbolRows = readStore(walker, displayWalk, "FamilySymbol.m_pParams");
      findRow(symbolRows, edit.parameterId, 1);
      const source: FormulaSymbol = { record: { ...display, walk: displayWalk }, values: symbolRows };
      const updates = recalculateFor(source, { body, store });
      for (const update of updates) checkFormulaDependencies(walk, update.id);
      updates.push({ id: edit.parameterId, storage, bytes: replacement, mode: 1 });
      writeFormulaValues(owner, pointer, store, updates.map((update) => ({ ...update, mode: 0 })));
      return records.length === 0 ? null : ParameterWriter.planResult(records, null);
    }

    const sources = new Map<bigint, FormulaSymbol>();
    const seenInstances = new Set<bigint>();
    let hasInstanceResults = false;
    const originalInput = location(findRow(store, input.id, 0)!, input.storage, idWidth);

    for (const [id, record] of symbols) {
      if (record === null || (id !== edit.elementId && (masterIds.has(id)
        || integer(record.walk, "FamilySymbol.m_familyId") !== familyId
        || integer(record.walk, "FamilySymbol.m_ownerInstanceId") !== -1n))) {
        throw unverified("A derived formula symbol could not be verified.");
      }
      // Global edits write the associated primary type, even when placements use derived copies.
      if (driven !== null && id !== edit.elementId) continue;
      const full = id === edit.elementId ? walk : walker.run(record.body, 0, record.body.length, record.classId);
      verifyFormulaRecord(full, id);
      const rows = id === edit.elementId ? store : readStore(walker, full, pointer);
      if (equation !== null && id !== edit.elementId && !sameLinear(readEquation(full, rows), equation)) {
        throw unverified("A derived symbol has a different formula inverse from its master.");
      }
      const before = location(findRow(rows, input.id, 0)!, input.storage, idWidth);
      if (!equalBytes(span(record.body, before), span(body, originalInput))) {
        throw unverified("The derived formula input disagrees with its master.");
      }

      const source: FormulaSymbol = { record: { ...record, walk: full }, values: rows };
      sources.set(id, source);
      const results = recalculateFor(source);
      if (inverse && !results.some((result) => result.id === edit.parameterId
        && (input.storage === StorageType.Integer || equalBytes(result.bytes, replacement)))) {
        throw unverified("The verified forward calculation does not reproduce the formula inverse.");
      }
      hasInstanceResults ||= results.some((result) => result.mode === 1);
      results.push(input);
      writeFormulaValues(source.record, pointer, rows, results);
    }

    if (hasInstanceResults) ParameterWriter.scanPartitions(root, tags, idWidth, readInstance, pending);
    return records.length === 0 ? null : ParameterWriter.planResult(records, null);

    function readEquation(record: Walk, rows: FamilyStore): ParameterFormulaEvaluator.Linear {
      const linear = resolve(edit.parameterId, ParameterFormulaEvaluator.MAX_DEPTH);
      if (linear.inputId <= 0n) throw unverified("The loaded type formula does not have one writable input.");
      return linear;

      function resolve(id: bigint, depth: number): ParameterFormulaEvaluator.Linear {
        const row = FamilyFormulaPropagation.findFormulaRow(rows, id);
        const format = readFormat(id);
        if (row.instance !== 0n || format.kind !== ParameterFormulaEvaluator.ValueKind.Number || !independent.has(id)) {
          throw unverified("The formula inverse contains an unverified type parameter.");
        }
        if (row.fields[1]!.integer === 0n) return ParameterFormulaEvaluator.linearInput(id, format.formulaUnit);
        const value = ParameterFormulaEvaluator.readLinear(walker, record, row.fields[1]!, depth, resolve);
        if (value.offset.unit !== format.formulaUnit) throw unverified("A formula inverse has incompatible units.");
        if (id !== edit.parameterId && format.storage === StorageType.Integer
          && (value.inputId <= 0n || readFormat(value.inputId).storage !== StorageType.Integer
            || value.scale !== Math.trunc(value.scale) || value.offset.number !== Math.trunc(value.offset.number))) {
          throw unverified("A formula inverse would have to reverse an intermediate rounding step.");
        }
        return value;
      }
    }

    function readInstance(number: number, record: ParameterWriter.ScannedRecord): void {
      if (record.block !== 0 || record.channel !== 102 || record.body.length < 2 || !elementIds.has(record.owner)) return;
      const id = readU16(record.body);
      if (walker.class(id)?.name !== "FamilyInstance") return;
      const data = record.body.slice();
      const header = walker.run(data, 0, data.length, id, { rootOnly: true });
      const master = header.rootRead ? integer(header, "FamilyInstance.m_masterSymbolId") : null;
      if (master === null) throw unverified("A family instance's master symbol link could not be verified.");
      if (master !== edit.elementId) return;
      if (seenInstances.has(record.owner)) throw unverified("A dependent family instance has more than one project record.");
      seenInstances.add(record.owner);
      const full = walker.run(data, 0, data.length, id);
      verifyFormulaRecord(full, record.owner);
      const effective = instanceSymbol(walker, full);
      const source = sources.get(driven === null ? effective : edit.elementId);
      if (integer(full, "FamilyInstance.m_superInstanceId") !== -1n || !symbols.has(effective) || source === undefined) {
        throw unverified("A dependent family instance is nested or has an unverified effective type.");
      }
      const instancePointer = "FamilyInstance.m_pInstParams";
      const rows = readStore(walker, full, instancePointer);
      const results = recalculateFor(source, { body: data, store: rows });
      writeFormulaValues({ partition: number, id: record.owner, body: data, classId: id, walk: full }, instancePointer, rows,
        results.map((result) => ({ ...result, mode: 0 })));
    }

    function recalculateFor(source: FormulaSymbol, values: FamilyFormulaPropagation.InstanceValues | null = null): ValueEdit[] {
      const readSymbolFormat = (id: bigint): FormulaParameterStorage => {
        if (FamilyFormulaPropagation.findFormulaRow(source.values, id).instance
          !== FamilyFormulaPropagation.findFormulaRow(declaration, id).instance) {
          throw unverified("A loaded formula value's scope disagrees with its family declaration.");
        }
        return readFormat(id);
      };
      return FamilyFormulaPropagation.recalculate(walker, source.record.walk, source.record.body, [source.values],
        source.values, null, input.id, input.bytes, idWidth,
        (id) => independent.has(id) && (!instance || FamilyFormulaPropagation.findFormulaRow(declaration, id).instance === 1n),
        readSymbolFormat, (id) => declaredDependencies.get(id) ?? null, values)
        .map((result) => ({
          id: result.id,
          storage: result.format.storage,
          bytes: result.replacement,
          mode: Number(FamilyFormulaPropagation.findFormulaRow(source.values, result.id).instance),
        }));
    }

    function readFormat(id: bigint): FormulaParameterStorage {
      const known = formats.get(id);
      if (known) return known;
      const data = definitions.get(id);
      if (data === undefined || data.length < 2) throw unverified("A loaded formula parameter definition was not found.");
      const type = walker.class(readU16(data))?.name ?? null;
      if (type !== "ParamElemFamily" && type !== "ParamElemExternal") {
        throw unverified("A formula references a parameter outside the loaded family definition.");
      }
      const { walk: decoded, slot: index } = UserParameterWriter.readDefinition(walker, data,
        new ParameterWriter.Edit(edit.elementId, id, null));
      const declaredMode = FamilyFormulaPropagation.findFormulaRow(declaration, id).instance;
      if (type === "ParamElemFamily" ? integer(decoded, "ParamElemFamily.m_instanceParam") !== declaredMode
        : integer(decoded, ALL_ITEMS_KEY_PREFIX + "bindings#") !== 0n) {
        throw unverified("A loaded formula parameter's definition disagrees with its family declaration.");
      }
      const format = FormulaParameterStorage.read(walker, decoded, index, true);
      formats.set(id, format);
      return format;
    }

    function writeFormulaValues(target: ProjectRecord, storePointer: string, rows: FamilyStore, updates: Iterable<ValueEdit>): void {
      const located = [...updates].map((update) => ({ update, location: location(rowFor(rows, update), update.storage, idWidth) }));
      // OrderByDescending is a stable sort.
      const locations = located.map((item, index) => ({ item, index }))
        .sort((a, b) => b.item.location.offset - a.item.location.offset || a.index - b.index).map((entry) => entry.item);
      let data = target.body;
      for (const { update, location: at } of locations) {
        const controlling = target.id === edit.elementId && update.id === edit.parameterId ? (driven?.globalId ?? null) : null;
        GlobalParameterWriter.verifyElementParameter(walker, target.walk, idWidth, elementIds, globals, update.id, controlling);
        if (driven !== null) verifySeparateNamedValue(target.walk, update.id);
        if (!equalBytes(span(target.body, at), update.bytes)) data = ParameterWriter.replaceValue(data, at.offset, at.length, update.bytes);
      }
      if (data === target.body) return;
      const readBack = readStore(walker, walker.run(data, 0, data.length, target.classId), storePointer);
      for (const { update } of locations) {
        const at = location(rowFor(readBack, update), update.storage, idWidth);
        if (!equalBytes(span(data, at), update.bytes)) throw unverified("An updated loaded formula value could not be read back.");
      }
      records.push(ParameterWriter.recordEdit(target.partition, 102, target.id, data));

      function rowFor(values: FamilyStore, update: ValueEdit): NamedValue {
        const value = FamilyFormulaPropagation.findFormulaRow(values, update.id);
        if (value.instance !== BigInt(update.mode)) {
          throw unverified("A loaded formula value's instance or type scope disagrees with its definition.");
        }
        return value;
      }
    }

    function verifyFormulaRecord(record: Walk, id: bigint): void {
      if (!record.exact || record.emptyEntityAt >= 0 || integer(record, "m_id") !== id
        || record.queue.some((tag) => walker.isA(tag, "GroupMembership"))) {
        throw unverified("A loaded formula record could not be verified or belongs to a group.");
      }
    }
  }
}

export function tryPlanTypeIdentity(
  root: RvtRoot, tags: PartitionTags, idWidth: number, walker: WideBlockWalker, elementIds: ReadonlySet<bigint>,
  globals: ReadonlySet<bigint>, category: number | null, edit: ParameterWriter.Edit, walk: Walk, storage: StorageTypeValue,
  replacement: Uint8Array, pending: ParameterWriter.Pending, driven: GlobalParameterWriter.PropertyValue | null,
): { plan: ParameterWriter.PlanResult | null } | false {
  const { family, display: target, symbols, masterIds } = readOwnership(root, tags, idWidth, walker, elementIds, category,
    edit.elementId, walk, pending, false);
  const targetMaster = integer(target.walk, "FamilySymbol.m_masterId");
  const derivedTarget = targetMaster !== null && targetMaster > 0n;
  if ((derivedTarget && masterIds.has(target.id)) || family.emptyEntityAt >= 0 || walk.emptyEntityAt >= 0) {
    throw unverified("The loaded identity field requires a verified primary symbol and supported derived copies.");
  }
  checkFormulaDependencies(family, edit.parameterId);
  checkFormulaDependencies(walk, edit.parameterId);

  const declaration = findRow(readStore(walker, family, "FamilyBase.m_familyParams"), edit.parameterId, 0, false);
  const pointer = "FamilySymbol.m_pParams";
  const row = findRow(readStore(walker, walk, pointer), edit.parameterId, 0, false);
  if ((declaration === null) !== (row === null) || countLocalReferences(walk) !== (row === null ? 0 : 1)) {
    throw unverified("The loaded identity field has an ambiguous parameter store.");
  }
  if (row === null) {
    if (symbols.size !== 1) verifyLocalSymbolStores(walker, edit, walk, storage, target, symbols, masterIds);
    return false;
  }

  if (derivedTarget && driven === null) throw unverified("An imported identity value must be edited on the primary symbol.");

  if (!hasIdentityStorage(declaration!) || !hasIdentityStorage(row) || ParameterWriter.findValue(walker, walk, edit, storage) !== null) {
    throw unverified("The loaded identity field has an unverified value or competing typed store.");
  }

  const records: ParameterWriter.RvtPartitionRecordEdit[] = [];
  const original = location(row, storage, idWidth);
  const originalValue = span(target.body, original);
  if (driven !== null && !equalBytes(originalValue, driven.previous)) {
    throw unverified("The controlled family identity value disagrees with the saved global value.");
  }
  // Cost is the only numeric identity field; a global assignment was already checked on the global's own change.
  if (storage === StorageType.Double && driven === null) {
    ParameterFormulaEvaluator.verifyStableChange(readDouble(originalValue), readDouble(replacement));
  }
  replaceNamedValue(target, original);
  for (const [id, symbol] of symbols) {
    if (derivedTarget || id === target.id) continue;
    if (symbol === null || masterIds.has(id)
      || integer(symbol.walk, "FamilySymbol.m_familyId") !== integer(family, "m_id")
      || integer(symbol.walk, "FamilySymbol.m_ownerInstanceId") !== -1n) {
      throw unverified("A derived family symbol could not be verified for the identity edit.");
    }
    const full = walker.run(symbol.body, 0, symbol.body.length, symbol.classId);
    if (driven === null) GlobalParameterWriter.verifyElementParameter(walker, full, idWidth, elementIds, globals, edit.parameterId);
    checkFormulaDependencies(full, edit.parameterId);
    const copy = findRow(readStore(walker, full, pointer), edit.parameterId, 0)!;
    const position = location(copy, storage, idWidth);
    if (full.emptyEntityAt >= 0 || countLocalReferences(full) !== 1 || !hasIdentityStorage(copy)
      || ParameterWriter.findValue(walker, full, edit, storage) !== null
      || full.queue.some((tag) => walker.isA(tag, "GroupMembership"))) {
      throw unverified("A stored identity copy has an unverified layout.");
    }
    if (driven !== null) continue;
    if (!equalBytes(span(symbol.body, position), originalValue)) {
      throw unverified("A stored identity copy cannot be verified against its primary symbol.");
    }
    replaceNamedValue(symbol, position);
  }
  return { plan: records.length !== 0 ? ParameterWriter.planResult(records, null) : null };

  function replaceNamedValue(owner: ProjectRecord, at: { offset: number; length: number }): void {
    if (equalBytes(span(owner.body, at), replacement)) return;
    const updated = ParameterWriter.replaceValue(owner.body, at.offset, at.length, replacement);
    const verified = walker.run(updated, 0, updated.length, owner.classId);
    const readBack = location(findRow(readStore(walker, verified, pointer), edit.parameterId, 0)!, storage, idWidth);
    if (readBack.length !== replacement.length || countLocalReferences(verified) !== 1
      || !equalBytes(span(updated, readBack), replacement)) {
      throw unverified("The loaded identity value could not be read back.");
    }
    records.push(ParameterWriter.recordEdit(owner.partition, 102, owner.id, updated));
  }

  function countLocalReferences(owner: Walk): number {
    return owner.captures.filter((c) => c.field === "m_paramId" && c.integer === edit.parameterId
      && !c.declaringClass.startsWith("ParamValue")).length;
  }

  function hasIdentityStorage(value: NamedValue): boolean {
    return value.fields[3]!.integer === -1n && value.fields[5]!.integer === 0n
      && (storage === StorageType.String ? value.fields[2]!.real === 0 : value.fields[0]!.text === "");
  }
}

export function verifyLocalValueEdit(
  root: RvtRoot, tags: PartitionTags, idWidth: number, walker: WideBlockWalker, elementIds: ReadonlySet<bigint>,
  category: number | null, edit: ParameterWriter.Edit, walk: Walk, storage: StorageTypeValue, reference: Walk | null,
  projectReference: ProjectFamilyReference | null, pending: ParameterWriter.Pending, instance: boolean,
): void {
  const { family, display, symbols, masterIds } = readOwnership(root, tags, idWidth, walker, elementIds, category,
    edit.elementId, walk, pending, instance);
  if (family.emptyEntityAt >= 0) throw unverified("The loaded family declarations could not be read exactly.");
  if (storage === StorageType.ElementId) UserParameterWriter.verifyFamilyReferenceOwner(family, reference, projectReference, edit);
  if (readStore(walker, family, "FamilyBase.m_familyParams").rows.some((row) => row.id === edit.parameterId)) {
    if (edit.parameterId <= 0n) throw unverified("The built-in parameter also has a value in the family store.");
    throw new RvtWriteRefused(edit.value === null ? "unsupported-parameter-clear" : "unsupported-parameter",
      "This edit requires a parameter value separate from the loaded family declaration.");
  }
  if (instance) {
    verifyLocalStore(walk, edit.parameterId);
    return;
  }
  verifyLocalSymbolStores(walker, edit, walk, storage, display, symbols, masterIds);
}

function verifyLocalSymbolStores(walker: WideBlockWalker, edit: ParameterWriter.Edit, walk: Walk, storage: StorageTypeValue,
  display: ProjectRecord, symbols: Map<bigint, ProjectRecord | null>, masterIds: Set<bigint>): void {
  // Revit edits the addressed symbol's own value in the element store.
  const master = integer(display.walk, "FamilySymbol.m_masterId");
  const masterId = master !== null && master > 0n ? master : display.id;
  const familyId = integer(display.walk, "FamilySymbol.m_familyId");
  for (const [id, symbol] of symbols) {
    const primary = id === masterId;
    if (primary && id !== edit.elementId) continue;
    if (symbol === null || (!primary && (masterIds.has(id) || integer(symbol.walk, "FamilySymbol.m_familyId") !== familyId
      || integer(symbol.walk, "FamilySymbol.m_ownerInstanceId") !== -1n))) {
      throw unverified("A derived family symbol could not be verified for editing.");
    }
    const symbolWalk = id === edit.elementId ? walk : walker.run(symbol.body, 0, symbol.body.length, symbol.classId);
    verifyLocalStore(symbolWalk, edit.parameterId);
    ParameterWriter.findValue(walker, symbolWalk, edit, storage);
  }
}

function verifyLocalStore(owner: Walk, parameterId: bigint): void {
  if (!owner.exact || owner.emptyEntityAt >= 0
    || owner.captures.some((c) => c.field === "m_paramId" && c.integer === parameterId && !c.declaringClass.startsWith("ParamValue"))) {
    throw unverified("A family element has an unverified parameter store.");
  }
}

function readOwnership(
  root: RvtRoot, tags: PartitionTags, idWidth: number, walker: WideBlockWalker, elementIds: ReadonlySet<bigint>,
  category: number | null, elementId: bigint, walk: Walk, pending: ParameterWriter.Pending, instance: boolean,
): { family: Walk; display: ProjectRecord; symbols: Map<bigint, ProjectRecord | null>; masterIds: Set<bigint> } {
  if (category === null || !(category < -1) || (instance && integer(walk, "FamilyInstance.m_superInstanceId") !== -1n)) {
    throw unverified("A main-model, top-level family element could not be verified.");
  }

  let masterId: bigint;
  if (instance) masterId = integer(walk, "FamilyInstance.m_masterSymbolId") ?? -1n;
  else {
    const linked = integer(walk, "FamilySymbol.m_masterId");
    masterId = linked === -1n ? elementId : linked !== null && linked > 0n ? linked : -1n;
  }
  const displayId = instance ? instanceSymbol(walker, walk) : elementId;
  if (masterId <= 0n || displayId <= 0n || !elementIds.has(masterId) || !elementIds.has(displayId)
    || (!instance && integer(walk, "FamilySymbol.m_ownerInstanceId") !== -1n)) {
    throw unverified("The family element's master and effective symbols could not be verified.");
  }

  const families = new Map<bigint, Uint8Array | null>();
  const symbols = new Map<bigint, ProjectRecord | null>();
  const masterIds = new Set<bigint>();
  ParameterWriter.scanPartitions(root, tags, idWidth, (number, record) => {
    if (record.block !== 0 || record.channel !== 102 || record.body.length < 2 || !elementIds.has(record.owner)) return;
    const cls = readU16(record.body);
    const name = walker.class(cls)?.name;
    const id = record.owner;
    if (name === "Family") {
      families.set(id, families.has(id) ? null : record.body.slice());
      return;
    }
    if (name !== "FamilySymbol" || (instance && id !== masterId && id !== displayId)) return;
    const data = record.body.slice();
    const symbol = walker.run(data, 0, data.length, cls, { rootOnly: true });
    const master = symbol.rootRead ? integer(symbol, "FamilySymbol.m_masterId") : null;
    if (!symbol.rootRead || integer(symbol, "m_id") !== id || master === null) {
      throw unverified("A family symbol's master link could not be read exactly.");
    }
    if (master > 0n) masterIds.add(master);
    if (id === masterId || id === displayId || master === masterId) {
      symbols.set(id, symbols.has(id) ? null : { partition: number, id, body: data, classId: cls, walk: symbol });
    }
  }, pending);
  const masterSymbol = symbols.get(masterId) ?? null;
  const familyId = masterSymbol === null ? null : integer(masterSymbol.walk, "FamilySymbol.m_familyId");
  const family = familyId === null ? null : families.get(familyId) ?? null;
  const display = symbols.get(displayId) ?? null;
  if (masterSymbol === null
    || integer(masterSymbol.walk, "FamilySymbol.m_masterId") !== -1n
    || integer(masterSymbol.walk, "FamilySymbol.m_ownerInstanceId") !== -1n
    || familyId === null || family === null || display === null
    || integer(display.walk, "FamilySymbol.m_familyId") !== familyId
    || (displayId !== masterId && integer(display.walk, "FamilySymbol.m_masterId") !== masterId)) {
    throw unverified("The active family and its symbols could not be identified uniquely.");
  }

  const familyWalk = walker.run(family, 0, family.length, readU16(family));
  if (!familyWalk.exact || integer(familyWalk, "m_id") !== familyId || integer(familyWalk, "FamilyBase.m_inPlace") !== 0n
    || integer(familyWalk, "FamilyBase.m_categoryId") !== BigInt(category)) {
    throw unverified("The loaded family's ownership or category could not be verified.");
  }
  return { family: familyWalk, display, symbols, masterIds };
}

export function instanceSymbol(walker: WideBlockWalker, walk: Walk): bigint {
  const instanceInfo = walk.captures.filter((c) => c.key === "InstInfoBase.m_symbolId" && c.queueIndex >= 0
    && walker.isA(walk.queue[c.queueIndex]!, "InstanceInfo"));
  return instanceInfo.length === 1 ? instanceInfo[0]!.integer : -1n;
}

export function checkFormulaDependencies(walk: Walk, parameterId: bigint): void {
  if (walk.captures.some((c) => c.key === "formula-reference" && c.integer === parameterId)) {
    throw unverified("The parameter is used by a saved family formula.");
  }
}

/** `ReadStore(walker, walk, pointer)`: the `FamilyParams` store an owned pointer of the root names. */
export function readStore(walker: WideBlockWalker, walk: Walk, pointer: string): FamilyStore {
  const tag = walk.exact ? integer(walk, pointer) : null;
  const slots = tag === null ? [] : walk.queue.map((cls, index) => ({ cls, index })).filter((p) => BigInt(p.cls) === tag);
  if (tag === null || walker.class(Number(tag))?.name !== "FamilyParams" || slots.length !== 1) {
    throw unverified("The element's own FamilyParams store could not be read exactly.");
  }
  const slot = slots[0]!.index;
  return readStoreCaptures(walk.captures.filter((c) => c.queueIndex === slot));
}

/** `ReadStore(captures)`: the rows of one `FamilyParams` array among the given captures. */
export function readStoreCaptures(captures: Iterable<Capture>): FamilyStore {
  const items = [...captures];
  const counts = items.filter((c) => c.key === "FamilyParams.m_params#");
  if (counts.length !== 1 || counts[0]!.valueOffset < 0) throw unverified("The FamilyParams array count could not be read exactly.");
  const count = counts[0]!;
  const fields = items.filter((c) => c.declaringClass === "NamedParam");
  if (BigInt(fields.length) !== count.integer * BigInt(NAMED_FIELDS.length)) {
    throw unverified("The NamedParam records could not be identified exactly.");
  }
  const rows: Capture[][] = [];
  for (let i = 0; i < fields.length; i += NAMED_FIELDS.length) rows.push(fields.slice(i, i + NAMED_FIELDS.length));
  if (rows.some((group) => group.some((c, i) => c.field !== NAMED_FIELDS[i]))) {
    throw unverified("The NamedParam layout could not be verified.");
  }
  return { countOffset: count.valueOffset, rows: rows.map((row) => new NamedValue(row)) };
}

export function insertNamedParam(body: Uint8Array, store: FamilyStore, row: Uint8Array): Uint8Array {
  const minimum = store.countOffset + 4;
  const insertion = store.rows.length === 0 ? minimum : store.rows.at(-1)!.fields[7]!.valueOffset + 1;
  const stored = store.countOffset + 4 <= body.length
    ? new DataView(body.buffer, body.byteOffset + store.countOffset, 4).getUint32(0, true) : -1;
  if (insertion < minimum || insertion > body.length || stored !== store.rows.length) {
    throw unverified("The family parameter array does not have a verified inline layout.");
  }
  const updated = ParameterWriter.replaceValue(body, insertion, 0, row);
  new DataView(updated.buffer, updated.byteOffset + store.countOffset, 4).setInt32(0, store.rows.length + 1, true);
  return updated;
}

export function findRow(store: FamilyStore, parameterId: bigint, mode: number, required = true): NamedValue | null {
  const matches = store.rows.filter((row) => row.id === parameterId);
  if (matches.length === 0 && !required) return null;
  if (matches.length === 0) throw unverified("The element has no unique locally stored family parameter value.");
  if (matches.length !== 1 || matches[0]!.instance !== BigInt(mode)) {
    throw unverified("The stored family parameter does not match its instance or type scope.");
  }
  const named = matches[0]!;
  if (named.isDriven) throw unverified("The family parameter has a saved expression or is reporting.");
  return named;
}

export function location(row: NamedValue, storage: StorageTypeValue, idWidth: number): { offset: number; length: number } {
  const value = row.value(storage);
  let length = 0;
  if (storage === StorageType.String && value.kind === CaptureKind.Text && value.text !== null && value.text !== undefined) {
    length = 4 + 2 * value.text.length;
  } else if (storage === StorageType.Integer && value.kind === CaptureKind.Integer) length = 4;
  else if (storage === StorageType.Double && value.kind === CaptureKind.Real) length = 8;
  else if (storage === StorageType.ElementId && value.kind === CaptureKind.Integer
    && row.fields[4]!.valueOffset - value.valueOffset === idWidth) length = idWidth;
  if (value.valueOffset < 0 || length === 0) throw unverified("The family parameter value does not match its definition.");
  return { offset: value.valueOffset, length };
}
