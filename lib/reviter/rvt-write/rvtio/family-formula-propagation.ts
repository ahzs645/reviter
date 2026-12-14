/**
 * Recalculation of family formulas after one input changes, for loaded and standalone family writes.
 *
 * Port of RvtIO `src/RvtIO/Writing/FamilyFormulaPropagation.cs` (MIT, copyright (c) 2026 mahach666; see
 * THIRD-PARTY-NOTICES.md). Everything is ported.
 */

import { RvtWriteRefused } from "../source.ts";
import { StorageType, UnitType } from "./built-ins.ts";
import type { FormulaParameterStorage } from "./formula-parameter-storage.ts";
import { findRow, location, type FamilyStore, type NamedValue } from "./loaded-family-parameter-writer.ts";
import * as ParameterFormulaEvaluator from "./parameter-formula-evaluator.ts";
import { unverified } from "./parameter-writer.ts";
import type { Capture, Walk, WideBlockWalker } from "./wide-block-walker.ts";

type FormulaValue = ParameterFormulaEvaluator.Value;

const FORMULA_REFERENCE = "formula-reference";

export type Result = { id: bigint; format: FormulaParameterStorage; replacement: Uint8Array };
export type InstanceValues = { body: Uint8Array; store: FamilyStore };
type Change = { before: FormulaValue; after: FormulaValue };

const equalBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((value, i) => value === b[i]);

/** Every parameter's formula dependents: by input id, the ids of the rows whose formulas reference it. */
export function dependencies(family: Walk, store: FamilyStore): Map<bigint, Set<bigint>> {
  const dependents = new Map<bigint, Set<bigint>>();
  indexDependencies(family, store, references(family), new Set<number>(), dependents);
  return dependents;
}

export function recalculate(
  walker: WideBlockWalker,
  family: Walk,
  body: Uint8Array,
  stores: Iterable<FamilyStore>,
  selected: FamilyStore,
  activeMirror: FamilyStore | null,
  inputId: bigint,
  inputValue: Uint8Array,
  idWidth: number,
  canRecalculate: (id: bigint) => boolean,
  formatOf: (id: bigint) => FormulaParameterStorage,
  declaredUses: ((id: bigint) => ReadonlySet<bigint> | null | undefined) | null = null,
  instance: InstanceValues | null = null,
): Result[] {
  const refs = references(family);
  const referencesInput = [...refs.values()].some((group) => group.some((c) => c.integer === inputId));
  if (!referencesInput && (declaredUses?.(inputId) ?? null) === null) return [];

  const formulaSlots = new Set<number>();
  const dependents = new Map<bigint, Set<bigint>>();
  const mirrorDependents = new Map<bigint, Set<bigint>>();
  for (const store of stores) {
    indexDependencies(family, store, refs, formulaSlots,
      store === selected ? dependents : store === activeMirror ? mirrorDependents : null);
  }

  const affected = new Set<bigint>([inputId]);
  const remaining: bigint[] = [inputId];
  while (remaining.length > 0) {
    const id = remaining.shift()!;
    if (!canRecalculate(id)) throw unverified("A parameter in the family formula chain also drives geometry or another element.");
    const uses = dependents.get(id) ?? null;
    if (activeMirror !== null && !sameUses(uses, mirrorDependents.get(id) ?? null)) {
      throw unverified("The active type and current family formula dependencies disagree.");
    }
    if (declaredUses !== null && !sameUses(uses, declaredUses(id) ?? null)) {
      throw unverified("The loaded type and family formula dependencies disagree.");
    }
    if (uses === null) continue;
    for (const dependent of uses) {
      if (!affected.has(dependent)) {
        affected.add(dependent);
        remaining.push(dependent);
      }
    }
  }
  for (const [slot, group] of refs) {
    if (!formulaSlots.has(slot) && group.some((c) => affected.has(c.integer))) {
      throw unverified("A parameter in the family formula chain is referenced outside the family type values.");
    }
  }
  if (affected.size === 1) return [];

  const editsInstanceInput = instance !== null && findFormulaRow(selected, inputId).instance === 1n;
  const result: Result[] = [];
  const resolved = new Map<bigint, Change>();
  const evaluating = new Set<bigint>();
  for (const id of affected) resolve(id, ParameterFormulaEvaluator.MAX_DEPTH);
  return result;

  function resolve(id: bigint, depth: number): Change {
    const known = resolved.get(id);
    if (known) return known;
    if (depth <= 0 || evaluating.has(id)) throw unverified("The family formula dependency chain cannot be resolved.");
    evaluating.add(id);

    const row = findFormulaRow(selected, id);
    const format = formatOf(id);
    const instanceRow = instance !== null && row.instance === 1n
      ? findRow(instance.store, id, 0, affected.has(id))
      : null;
    const at = location(instanceRow ?? row, format.storage, idWidth);
    const stored = (instanceRow === null ? body : instance!.body).subarray(at.offset, at.offset + at.length);
    const oldValue = format.decode(stored);
    const mirror = activeMirror === null ? null : findFormulaRow(activeMirror, id);
    if (mirror !== null) {
      const copy = location(mirror, format.storage, idWidth);
      if (copy.offset === at.offset || !equalBytes(stored, body.subarray(copy.offset, copy.offset + copy.length))
        || mirror.instance !== row.instance || mirror.fields[1]!.integer !== row.fields[1]!.integer) {
        throw unverified("The active type and current family formula values disagree.");
      }
    }

    let change: Change;
    if (id === inputId) {
      change = { before: oldValue, after: format.decode(inputValue) };
      if (format.storage === StorageType.Double) {
        ParameterFormulaEvaluator.verifyStableChange(change.before.number, change.after.number);
      }
    } else if (affected.has(id)) {
      // A retained intermediate result would need separate verification of downstream evaluation.
      const retainNearValue = editsInstanceInput && instanceRow !== null && format.unit === UnitType.UT_Currency
        && !dependents.has(id);
      const replacement = evaluate(row, format, depth, stored, retainNearValue);
      if (mirror !== null && !equalBytes(replacement, evaluate(mirror, format, depth, stored, retainNearValue))) {
        throw unverified("The two active family formula copies produced different values.");
      }
      change = { before: oldValue, after: format.decode(replacement) };
      if (format.storage === StorageType.Double) {
        ParameterFormulaEvaluator.verifyStableChange(change.before.number, change.after.number);
      }
      if (instance === null || instanceRow !== null) result.push({ id, format, replacement });
    } else {
      change = { before: oldValue, after: oldValue };
    }

    evaluating.delete(id);
    resolved.set(id, change);
    return change;
  }

  function evaluate(row: NamedValue, format: FormulaParameterStorage, depth: number, stored: Uint8Array,
    retainNearValue: boolean): Uint8Array {
    const expression = row.fields[1]!;
    const savedNumber = retainNearValue ? format.decode(stored).number : 0;
    const shouldRetain = (calculated: FormulaValue): boolean => retainNearValue
      && ParameterFormulaEvaluator.isWithinVerifiedRelativeTolerance(savedNumber, calculated.number);
    const before = ParameterFormulaEvaluator.evaluate(walker, family, expression, depth, (id, left) => resolve(id, left).before);
    if (before === null || (!equalBytes(stored, format.encode(before)) && !shouldRetain(before))) {
      throw unverified("A family formula does not reproduce its stored value exactly.");
    }
    const after = ParameterFormulaEvaluator.evaluate(walker, family, expression, depth, (id, left) => resolve(id, left).after);
    if (after === null) {
      throw new RvtWriteRefused("invalid-parameter-value", "The family formula did not produce a value for this input.");
    }
    const replacement = format.encode(after);
    return shouldRetain(after) ? stored.slice() : replacement;
  }
}

function sameUses(actual: Set<bigint> | null, expected: ReadonlySet<bigint> | null): boolean {
  if (actual === null) return expected === null;
  if (expected === null || actual.size !== expected.size) return false;
  for (const id of actual) if (!expected.has(id)) return false;
  return true;
}

/** The positive formula references of the family record, grouped by the queued object they lie in, in first-seen order. */
function references(family: Walk): Map<number, Capture[]> {
  const groups = new Map<number, Capture[]>();
  for (const c of family.captures) {
    if (c.key !== FORMULA_REFERENCE || c.integer <= 0n) continue;
    const group = groups.get(c.queueIndex);
    if (group) group.push(c);
    else groups.set(c.queueIndex, [c]);
  }
  return groups;
}

function indexDependencies(family: Walk, store: FamilyStore, refs: Map<number, Capture[]>, owned: Set<number>,
  dependents: Map<bigint, Set<bigint>> | null): void {
  for (const row of store.rows) {
    if (row.fields[1]!.integer === 0n) continue;
    const pending: number[] = [ParameterFormulaEvaluator.childSlot(row.fields[1]!, family)];
    while (pending.length > 0) {
      const slot = pending.shift()!;
      if (owned.has(slot)) throw unverified("The family formula objects do not have unique ownership.");
      owned.add(slot);
      if (dependents !== null) {
        for (const reference of refs.get(slot) ?? []) {
          let uses = dependents.get(reference.integer);
          if (!uses) dependents.set(reference.integer, (uses = new Set<bigint>()));
          uses.add(row.id);
        }
      }
      for (let child = family.queueCountAtStart[slot]!; child < family.queueEnd[slot]!; child += 1) pending.push(child);
    }
  }
}

export function findFormulaRow(store: FamilyStore, id: bigint): NamedValue {
  const matches = store.rows.filter((row) => row.id === id);
  const item = matches.length === 1 ? matches[0]! : null;
  if (item === null || (item.instance !== 0n && item.instance !== 1n) || item.fields[7]!.integer !== 0n) {
    throw unverified("A formula parameter has no unique stored value or is reporting.");
  }
  return item;
}
