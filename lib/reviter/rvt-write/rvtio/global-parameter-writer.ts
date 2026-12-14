/**
 * Global parameters: setting a global's own value (`ParamElemGlobal`), recalculating the globals whose formulas use it,
 * and writing the element properties the changed globals drive; plus the check of an element's global-parameter
 * associations that every element write makes.
 *
 * Port of RvtIO `src/RvtIO/Writing/GlobalParameterWriter.cs` (MIT, copyright (c) 2026 mahach666; see
 * THIRD-PARTY-NOTICES.md). Everything is ported.
 */

import { RvtWriteRefused } from "../source.ts";
import type { PartitionTags } from "../partition-stream.ts";
import { BuiltInParameter, StorageType, UnitType } from "./built-ins.ts";
import type { FormulaParameterStorage } from "./formula-parameter-storage.ts";
import { FormulaParameterStorage as FormulaStorage } from "./formula-parameter-storage.ts";
import * as ParameterFormulaEvaluator from "./parameter-formula-evaluator.ts";
import * as ParameterMeasurement from "./parameter-measurement.ts";
import * as ParameterWriter from "./parameter-writer.ts";
import type { RvtRoot } from "./root.ts";
import type { SchemaClass, SchemaField } from "./tf-schema.ts";
import * as UserParameterWriter from "./user-parameter-writer.ts";
import { CaptureKind, type Capture, type Walk, type WideBlockWalker } from "./wide-block-walker.ts";

const { integer } = UserParameterWriter;
const unverified = ParameterWriter.unverified;

type StorageTypeValue = (typeof StorageType)[keyof typeof StorageType];
type FormulaValue = ParameterFormulaEvaluator.Value;

const DEPENDENCY = "global-parameter-dependency";
const ASSOCIATED_PARAMETERS = "project-global-associations";
const ASSOCIATION_FIELDS = ["m_famParamId", "m_elemPropId", "m_geomTag", "m_bIsSymbol"];

export type GlobalRecord = { partition: number; classId: number; body: Uint8Array };
export type PropertyTarget = { elementId: bigint; parameterId: bigint };
export type ProjectDependencies = {
  globals: Map<bigint, GlobalRecord>;
  formulas: Map<bigint, Set<bigint>>;
  properties: Map<bigint, PropertyTarget[]>;
  otherConsumers: Set<bigint>;
};

/** A changed global's value, which the properties it controls take on. */
export class PropertyValue {
  readonly globalId: bigint;
  readonly format: FormulaParameterStorage;
  readonly previous: Uint8Array;
  readonly replacement: Uint8Array;
  constructor(globalId: bigint, format: FormulaParameterStorage, previous: Uint8Array, replacement: Uint8Array) {
    this.globalId = globalId;
    this.format = format;
    this.previous = previous;
    this.replacement = replacement;
  }

  verifyFormat(target: FormulaParameterStorage, allowSlopeGlobalToNumber = false): void {
    // Revit transfers the stored slope ratio directly between Slope and Number.
    const slopeNumber = (this.format.unit === UnitType.UT_Number && target.unit === UnitType.UT_Slope)
      || (allowSlopeGlobalToNumber && this.format.unit === UnitType.UT_Slope && target.unit === UnitType.UT_Number);
    if (target.storage !== this.format.storage || target.kind !== this.format.kind
      || (target.unit !== this.format.unit && !slopeNumber)) {
      throw unverified("The controlled property and global parameter have different types.");
    }
    target.decode(this.replacement);
  }
}

type Association = { globalId: bigint; parameterId: bigint; globalOffset: number; ordinary: boolean };
type FormulaChange = { before: FormulaValue; after: FormulaValue };

const equalBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((value, i) => value === b[i]);
const readU16 = (bytes: Uint8Array): number => bytes[0]! | (bytes[1]! << 8);

export function captureKey(declaring: SchemaClass, field: SchemaField): string | null {
  const d = declaring.name;
  const f = field.name;
  if ((d === "ParamIdPair" && f === "m_famParamId") || ((d === "DimSegInfo" || d === "ParamExprEntry") && f === "m_paramId")) {
    return DEPENDENCY;
  }
  if (d === "ParametrizedElemParamsCellBase" && f === "m_paramDrivenData") return ASSOCIATED_PARAMETERS;
  if (d === "ParamIdPair" && (f === "m_elemPropId" || f === "m_geomTag" || f === "m_bIsSymbol")) return f;
  if ((d === "ParamElemGlobal" && (f === "m_constraintId" || f === "m_propertyId" || f === "m_reporting" || f === "m_oExpression"))
    || (d === "ParamStorage" && (f === "m_dbl" || f === "m_elemId" || f === "m_int" || f === "m_storageType"))
    || (d === "AStringWrapper" && f === "m_str")) return d + "." + f;
  return ParameterFormulaEvaluator.captureKey(declaring, field);
}

export function verifyElementParameter(walker: WideBlockWalker, walk: Walk, idWidth: number, elementIds: ReadonlySet<bigint>,
  globals: ReadonlySet<bigint>, parameterId: bigint, controllingGlobal: bigint | null = null): void {
  if (!walk.exact || (globals.size !== 0 && walk.emptyEntityAt >= 0)) {
    throw unverified("The element's parameter associations could not be read exactly.");
  }
  const slots = walk.queue.map((tag, index) => ({ tag, index })).filter((item) => walker.isA(item.tag, "ParametrizedElemParamsCellBase"));
  let rows: Association[];
  if (slots.length === 0) rows = [];
  else if (slots.length === 1 && walker.class(slots[0]!.tag)?.name === "ProjectParametrizedElemParamsCell" && walk.emptyEntityAt < 0) {
    rows = readAssociations(walk, slots[0]!.index, idWidth, elementIds, globals);
  } else throw unverified("The element has an unsupported parameter association.");
  if (rows.some((row) => !row.ordinary)) throw unverified("The element has an unverified global parameter association.");
  const matching = rows.filter((row) => row.parameterId === parameterId);
  if (matching.length > 1) throw new Error("Sequence contains more than one matching element");
  const associationGlobal = matching[0]?.globalId ?? 0n;
  if (controllingGlobal !== null && associationGlobal !== controllingGlobal) {
    throw unverified("The element parameter is not associated with the expected global parameter.");
  }
  if (controllingGlobal === null && associationGlobal > 0n) {
    throw new RvtWriteRefused("read-only-parameter", "A global parameter controls this element parameter.");
  }
}

function readAssociations(walk: Walk, slot: number, idWidth: number, elementIds: ReadonlySet<bigint>,
  globals: ReadonlySet<bigint>): Association[] {
  const fields = walk.captures.filter((c) => c.queueIndex === slot);
  const rows = fields.filter((c) => c.declaringClass === "ParamIdPair");
  const counts = fields.filter((c) => c.key === ASSOCIATED_PARAMETERS + "#");
  if (counts.length !== 1 || counts[0]!.kind !== CaptureKind.Integer || counts[0]!.valueOffset < 0
    || BigInt(rows.length) !== counts[0]!.integer * BigInt(ASSOCIATION_FIELDS.length)) {
    throw unverified("The element's global parameter association list could not be read exactly.");
  }
  const count = counts[0]!;

  const seen = new Set<bigint>();
  const duplicates = new Set<bigint>();
  const associations: Association[] = [];
  let offset = count.valueOffset + 4;
  for (let i = 0; i < rows.length; i += ASSOCIATION_FIELDS.length) {
    const row = rows.slice(i, i + ASSOCIATION_FIELDS.length);
    const global = row[0]!;
    const property = row[1]!;
    if (row.some((c, k) => c.field !== ASSOCIATION_FIELDS[k]) || row.some((c) => c.kind !== CaptureKind.Integer)
      || global.valueOffset !== offset || property.valueOffset !== offset + idWidth
      || row[2]!.valueOffset !== offset + 2 * idWidth || row[3]!.valueOffset !== offset + 2 * idWidth + 4
      || global.integer <= 0n || !globals.has(global.integer)
      || property.integer === 0n || property.integer === -1n || property.integer < -0x80000000n
      || (property.integer > 0n && !elementIds.has(property.integer))) {
      throw unverified("The element has an unverified global parameter association.");
    }
    if (seen.has(property.integer)) duplicates.add(property.integer);
    seen.add(property.integer);
    associations.push({
      globalId: global.integer,
      parameterId: property.integer,
      globalOffset: global.valueOffset,
      ordinary: row[2]!.integer === -1n && row[3]!.integer === 0n,
    });
    offset += 2 * idWidth + 4 + 1;
  }
  return associations.map((row) => (duplicates.has(row.parameterId) ? { ...row, ordinary: false } : row));
}

export function plan(
  root: RvtRoot, tags: PartitionTags, idWidth: number, walker: WideBlockWalker, elementIds: ReadonlySet<bigint>,
  globals: ReadonlySet<bigint>, edit: ParameterWriter.Edit, pending: ParameterWriter.Pending, partition: number,
  body: Uint8Array, classId: number,
): ParameterWriter.PlanResult | null {
  if (edit.value === null) throw new RvtWriteRefused("unsupported-parameter-clear", "Global parameters require an explicit value.");

  const { walk, slot } = UserParameterWriter.readDefinition(walker, body, edit);
  const reporting = integer(walk, "ParamElemGlobal.m_reporting");
  const expression = integer(walk, "ParamElemGlobal.m_oExpression");
  if (walk.emptyEntityAt >= 0 || (reporting !== 0n && reporting !== 1n) || expression === null || expression < 0n) {
    throw unverified("The global parameter's formula and reporting state could not be verified.");
  }
  if (expression !== 0n || reporting === 1n) {
    throw new RvtWriteRefused("read-only-parameter", "A formula or reporting dimension drives this global parameter.");
  }
  verifyUnlinked(walk);

  // Supported edits change values only. The same dependency census applies to every global assignment in the batch.
  const dependencies = (pending.globalParameterDependencies
    ??= readDependencies(root, tags, idWidth, walker, elementIds, globals, pending)) as ProjectDependencies;
  if (dependencies.otherConsumers.has(edit.parameterId)) {
    throw unverified("A dimension or element property depends on this global parameter.");
  }

  const currency = isCurrency(walker, walk, slot);
  const { storage, replacement, quantity } = currency
    ? { storage: StorageType.Double as StorageTypeValue, replacement: ParameterWriter.encodeCost(edit.value), quantity: UnitType.UT_Currency }
    : UserParameterWriter.encode(walker, walk, slot, edit, idWidth, null);
  const result: ParameterWriter.RvtPartitionRecordEdit[] = [];
  const properties: { target: PropertyTarget; value: PropertyValue }[] = [];
  const at = valueLocation(walk, storage, idWidth);
  writeValue(result, edit.elementId, partition, body, classId, walker, storage, replacement, idWidth, at);
  const recalculates = dependencies.formulas.has(edit.parameterId);
  if (currency || ParameterMeasurement.isAdditionalSpec(quantity) || recalculates || dependencies.properties.has(edit.parameterId)) {
    const type = FormulaStorage.read(walker, walk, slot, true);
    const previous = body.subarray(at.offset, at.offset + at.length);
    const input: FormulaChange = { before: type.decode(previous), after: type.decode(replacement) };
    if (type.storage === StorageType.Double) ParameterFormulaEvaluator.verifyStableChange(input.before.number, input.after.number);
    collectProperties(properties, dependencies, new PropertyValue(edit.parameterId, type, previous.slice(), replacement));
    if (recalculates) recalculate(result, properties, dependencies, pending, walker, edit.parameterId, input, idWidth);
    if (properties.length !== 0) {
      // Several globals can update different properties on the same record in this assignment.
      const staged = new ParameterWriter.Pending();
      for (const [key, record] of pending.records) staged.records.set(key, record);
      for (const { target, value } of properties) {
        const planned = ParameterWriter.plan(root, tags, idWidth, new ParameterWriter.Edit(target.elementId, target.parameterId, null),
          staged, value);
        staged.apply(planned);
        if (planned !== null) result.push(...planned.records);
      }
    }
  }
  return result.length === 0 ? null : ParameterWriter.planResult(result, null);
}

function isCurrency(walker: WideBlockWalker, walk: Walk, slot: number): boolean {
  return walker.class(walk.queue[slot]!)?.name === "ParamDefValue"
    && integer(walk, "ParamDefValue.m_restriction", slot) === 1n
    && integer(walk, "ParamDefValue.m_boundless", slot) === 0n
    && ParameterMeasurement.spec(walk, slot, "ParamDefValue", true) === UnitType.UT_Currency;
}

function collectProperties(properties: { target: PropertyTarget; value: PropertyValue }[], dependencies: ProjectDependencies,
  value: PropertyValue): void {
  const targets = dependencies.properties.get(value.globalId);
  if (!targets) return;
  for (const target of targets) {
    if (value.format.unit === UnitType.UT_Currency && target.parameterId < 0n
      && target.parameterId !== BigInt(BuiltInParameter.ALL_MODEL_COST)) {
      throw unverified("The Currency global parameter controls an unverified built-in property.");
    }
    properties.push({ target, value });
  }
}

function recalculate(result: ParameterWriter.RvtPartitionRecordEdit[], properties: { target: PropertyTarget; value: PropertyValue }[],
  dependencies: ProjectDependencies, pending: ParameterWriter.Pending, walker: WideBlockWalker, inputId: bigint,
  input: FormulaChange, idWidth: number): void {
  const affected = new Set<bigint>([inputId]);
  const remaining: bigint[] = [inputId];
  while (remaining.length > 0) {
    const next = remaining.shift()!;
    if (dependencies.otherConsumers.has(next)) {
      throw unverified("A dimension or element property depends on a value in the global formula chain.");
    }
    const consumers = dependencies.formulas.get(next);
    if (!consumers) continue;
    for (const consumer of consumers) {
      if (!affected.has(consumer)) {
        affected.add(consumer);
        remaining.push(consumer);
      }
    }
  }

  const calculated = new Map<bigint, FormulaChange>([[inputId, input]]);
  const evaluating = new Set<bigint>();
  for (const parameter of affected) resolve(parameter, ParameterFormulaEvaluator.MAX_DEPTH);

  function resolve(id: bigint, depth: number): FormulaChange {
    const known = calculated.get(id);
    if (known) return known;
    const record = dependencies.globals.get(id);
    if (depth <= 0 || evaluating.has(id) || record === undefined) {
      throw unverified("A global formula reference is missing or its dependency chain cannot be resolved.");
    }
    evaluating.add(id);

    const prior = ParameterWriter.pendingRecord(pending, record.partition, 0, 102, id);
    const body = prior ? prior.body.slice() : record.body;
    const { walk, slot } = UserParameterWriter.readDefinition(walker, body, new ParameterWriter.Edit(id, id, null));
    const type = FormulaStorage.read(walker, walk, slot, true);
    const at = valueLocation(walk, type.storage, idWidth);
    const stored = body.subarray(at.offset, at.offset + at.length);
    const oldValue = type.decode(stored);
    let value: FormulaChange = { before: oldValue, after: oldValue };
    if (affected.has(id)) {
      verifyUnlinked(walk);
      if (integer(walk, "ParamElemGlobal.m_reporting") !== 0n) {
        throw unverified("A reporting global parameter occurs in the formula chain.");
      }
      const roots = walk.captures.filter((c) => c.atRoot && c.key === "ParamElemGlobal.m_oExpression");
      if (roots.length !== 1) throw unverified("The global formula root could not be verified.");
      const expression = roots[0]!;
      const before = ParameterFormulaEvaluator.evaluate(walker, walk, expression, depth, (reference, budget) => resolve(reference, budget).before);
      if (before !== null && !equalBytes(stored, type.encode(before))) {
        throw unverified("A dependent global formula does not reproduce its stored value exactly.");
      }
      const after = ParameterFormulaEvaluator.evaluate(walker, walk, expression, depth, (reference, budget) => resolve(reference, budget).after);
      if (after !== null) {
        const replacement = type.encode(after);
        value = { before: oldValue, after: type.decode(replacement) };
        if (type.storage === StorageType.Double) ParameterFormulaEvaluator.verifyStableChange(value.before.number, value.after.number);
        writeValue(result, id, record.partition, body, record.classId, walker, type.storage, replacement, idWidth, at);
        collectProperties(properties, dependencies, new PropertyValue(id, type, stored.slice(), replacement));
      }
    }
    evaluating.delete(id);
    calculated.set(id, value);
    return value;
  }
}

function verifyUnlinked(walk: Walk): void {
  if (integer(walk, "ParamElemGlobal.m_constraintId") !== -1n || integer(walk, "ParamElemGlobal.m_propertyId") !== -1n) {
    throw unverified("The global parameter has a dimension or property link that is outside the verified write scope.");
  }
}

function writeValue(result: ParameterWriter.RvtPartitionRecordEdit[], id: bigint, partition: number, body: Uint8Array,
  classId: number, walker: WideBlockWalker, storage: StorageTypeValue, replacement: Uint8Array, idWidth: number,
  at: { offset: number; length: number }): void {
  if (equalBytes(body.subarray(at.offset, at.offset + at.length), replacement)) return;

  const updated = ParameterWriter.replaceValue(body, at.offset, at.length, replacement);
  const verified = walker.run(updated, 0, updated.length, classId);
  let located: { offset: number; length: number } | null = null;
  if (verified.exact && verified.emptyEntityAt < 0) located = valueLocation(verified, storage, idWidth);
  if (!verified.exact || verified.emptyEntityAt >= 0 || located === null || located.offset !== at.offset
    || located.length !== replacement.length
    || !equalBytes(updated.subarray(at.offset, at.offset + replacement.length), replacement)) {
    throw unverified("The updated global parameter could not be read back.");
  }
  result.push(ParameterWriter.recordEdit(partition, 102, id, updated));
}

function valueLocation(walk: Walk, storage: StorageTypeValue, idWidth: number): { offset: number; length: number } {
  const field = (key: string, kind: (typeof CaptureKind)[keyof typeof CaptureKind]): Capture => {
    const found = walk.captures.filter((c) => c.queueIndex === -1 && c.key === key);
    if (found.length === 1 && found[0]!.valueOffset >= 0 && found[0]!.kind === kind) return found[0]!;
    throw unverified("The global parameter's value fields could not be located exactly.");
  };
  const reporting = field("ParamElemGlobal.m_reporting", CaptureKind.Integer).valueOffset;
  const number = field("ParamStorage.m_dbl", CaptureKind.Real);
  const reference = field("ParamStorage.m_elemId", CaptureKind.Integer);
  const int = field("ParamStorage.m_int", CaptureKind.Integer);
  const type = field("ParamStorage.m_storageType", CaptureKind.Integer);
  const expression = field("ParamElemGlobal.m_oExpression", CaptureKind.PointerClass).valueOffset;
  const texts = walk.captures.filter((c) => c.queueIndex === -1 && c.key === "AStringWrapper.m_str" && c.valueOffset === reporting + 1);
  const text = texts.length === 1 && texts[0]!.kind === CaptureKind.Text && texts[0]!.text !== null && texts[0]!.text !== undefined
    ? texts[0]! : null;
  if (text === null || reference.integer !== -1n || type.integer !== BigInt(storage)
    || !Number.isFinite(number.real) || (storage !== StorageType.Double && number.real !== 0)
    || (storage !== StorageType.Integer && int.integer !== 0n) || (storage !== StorageType.String && text.text!.length !== 0)) {
    throw unverified("The global parameter does not have the verified typed value layout.");
  }

  const textLength = 4 + 2 * text.text!.length;
  if (text.valueOffset + textLength !== number.valueOffset || number.valueOffset + 8 !== reference.valueOffset
    || reference.valueOffset + idWidth !== int.valueOffset || int.valueOffset + 4 !== type.valueOffset
    || type.valueOffset + 4 !== expression) {
    throw unverified("The global parameter's inline value could not be located exactly.");
  }

  if (storage === StorageType.String) return { offset: text.valueOffset, length: textLength };
  if (storage === StorageType.Integer) return { offset: int.valueOffset, length: 4 };
  if (storage === StorageType.Double) return { offset: number.valueOffset, length: 8 };
  throw unverified("The global parameter's storage type is outside the verified scope.");
}

function readDependencies(
  root: RvtRoot, tags: PartitionTags, idWidth: number, walker: WideBlockWalker, elementIds: ReadonlySet<bigint>,
  globalIds: ReadonlySet<bigint>, pending: ParameterWriter.Pending,
): ProjectDependencies {
  const globals = new Map<bigint, GlobalRecord>();
  const formulas = new Map<bigint, Set<bigint>>();
  const properties = new Map<bigint, PropertyTarget[]>();
  const otherConsumers = new Set<bigint>();
  const seen = new Set<bigint>();
  ParameterWriter.scanPartitions(root, tags, idWidth, (partition, record) => {
    const id = record.owner;
    if (record.block !== 0 || record.channel !== 102 || !elementIds.has(id)) return;
    if (seen.has(id) || record.body.length < 2) {
      throw unverified("A project element has an ambiguous global parameter dependency record.");
    }
    seen.add(id);

    const data = record.body.slice();
    const classId = readU16(data);
    const walk = walker.run(data, 0, data.length, classId);
    if (!walk.exact || walk.emptyEntityAt >= 0 || integer(walk, "m_id") !== id) {
      throw unverified("A project element could not be read exactly for global parameter dependencies.");
    }
    const global = walker.class(classId)?.name === "ParamElemGlobal";
    if (global) globals.set(id, { partition, classId, body: data });
    const claimed = new Set<number>();
    const slots = walk.queue.map((tag, index) => ({ tag, index })).filter((item) => walker.isA(item.tag, "ParametrizedElemParamsCellBase"));
    if (slots.length === 1 && walker.class(slots[0]!.tag)?.name === "ProjectParametrizedElemParamsCell") {
      for (const association of readAssociations(walk, slots[0]!.index, idWidth, elementIds, globalIds)) {
        if (association.ordinary
          && (association.parameterId > 0n || ParameterWriter.isSupportedBuiltInGlobalProperty(association.parameterId))) {
          let targets = properties.get(association.globalId);
          if (!targets) properties.set(association.globalId, (targets = []));
          targets.push({ elementId: id, parameterId: association.parameterId });
          claimed.add(association.globalOffset);
        }
      }
    }
    for (const field of walk.captures) {
      if (!(typeof field.integer === "bigint" && field.integer > 0n && (field.key === DEPENDENCY || field.key === "formula-reference"))) {
        continue;
      }
      if (global && field.key === "formula-reference") {
        let consumers = formulas.get(field.integer);
        if (!consumers) formulas.set(field.integer, (consumers = new Set<bigint>()));
        consumers.add(id);
      } else if (field.key !== DEPENDENCY || !claimed.has(field.valueOffset)) {
        otherConsumers.add(field.integer);
      }
    }
  }, pending);
  if (seen.size !== elementIds.size || [...elementIds].some((id) => !seen.has(id))) {
    throw unverified("The project element records are incomplete for global parameter dependency checks.");
  }
  return { globals, formulas, properties, otherConsumers };
}
