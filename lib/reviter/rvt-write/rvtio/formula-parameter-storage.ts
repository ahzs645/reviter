/**
 * How a parameter that takes part in a formula is stored: its storage type, spec and value
 * kind, with decoding and encoding of its saved bytes.
 *
 * Port of RvtIO `src/RvtIO/Writing/FormulaParameterStorage.cs` (MIT, copyright (c) 2026
 * mahach666; see THIRD-PARTY-NOTICES.md).
 */

import { StorageType, UnitType } from "./built-ins.ts";
import * as ParameterFormulaEvaluator from "./parameter-formula-evaluator.ts";
import * as ParameterMeasurement from "./parameter-measurement.ts";
import * as ParameterWriter from "./parameter-writer.ts";
import * as UserParameterWriter from "./user-parameter-writer.ts";
import { RvtWriteRefused } from "../source.ts";
import type { Walk, WideBlockWalker } from "./wide-block-walker.ts";

type FormulaValue = ParameterFormulaEvaluator.Value;
type ValueKind = ParameterFormulaEvaluator.ValueKind;
const { ValueKind } = ParameterFormulaEvaluator;

const INT_MIN = -0x80000000;
const INT_MAX = 0x7fffffff;

export class FormulaParameterStorage {
  readonly storage: StorageType;
  readonly unit: UnitType;
  readonly kind: ValueKind;
  readonly min: number;
  readonly max: number;

  constructor(storage: StorageType, unit: UnitType, kind: ValueKind, min = INT_MIN, max = INT_MAX) {
    this.storage = storage;
    this.unit = unit;
    this.kind = kind;
    this.min = min;
    this.max = max;
  }

  /** Revit uses scalar numbers for Currency and Slope in formulas and keeps their specs for associations. */
  get formulaUnit(): UnitType {
    return this.unit === UnitType.UT_Currency || this.unit === UnitType.UT_Slope ? UnitType.UT_Number : this.unit;
  }

  /** Record-struct equality. */
  equals(other: FormulaParameterStorage): boolean {
    return this.storage === other.storage && this.unit === other.unit && this.kind === other.kind && this.min === other.min
      && this.max === other.max;
  }

  static read(walker: WideBlockWalker, walk: Walk, slot: number, includeCurrency = false): FormulaParameterStorage {
    if (walk.emptyEntityAt >= 0) throw ParameterWriter.unverified("A formula parameter contains unverified stored data.");
    const integer = (key: string) => UserParameterWriter.integer(walk, key, slot);
    switch (walker.class(walk.queue[slot]!)?.name) {
      case "ParamDefValue": {
        if (integer("ParamDefValue.m_restriction") === 1n && integer("ParamDefValue.m_boundless") === 0n) {
          const unit = ParameterMeasurement.spec(walk, slot, "ParamDefValue", includeCurrency, true);
          if (unit !== null) return new FormulaParameterStorage(StorageType.Double, unit, ValueKind.Number);
        }
        break;
      }
      case "ParamDefInt": {
        const low = integer("ParamDefInt.m_lowBound");
        if (low === null || low < BigInt(INT_MIN) || low > BigInt(INT_MAX)) break;
        const high = integer("ParamDefInt.m_upBound");
        if (high === null || high < BigInt(INT_MIN) || high > BigInt(INT_MAX) || low > high) break;
        return new FormulaParameterStorage(StorageType.Integer, UnitType.UT_Number, ValueKind.Number, Number(low), Number(high));
      }
      case "ParamDefYesNo":
        return new FormulaParameterStorage(StorageType.Integer, UnitType.UT_Number, ValueKind.Boolean, 0, 1);
      case "ParamDefString":
        return new FormulaParameterStorage(StorageType.String, UnitType.UT_Number, ValueKind.Text);
    }
    throw ParameterWriter.unverified("A referenced parameter does not have a verified formula type.");
  }

  decode(bytes: Uint8Array): FormulaValue {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (this.storage === StorageType.Double) {
      const number = view.getFloat64(0, true);
      if (!Number.isFinite(number)) throw ParameterWriter.unverified("A stored formula number is not finite.");
      return ParameterFormulaEvaluator.value(number, this.formulaUnit);
    }
    if (this.storage === StorageType.String) {
      return ParameterFormulaEvaluator.Value.string(new TextDecoder("utf-16le").decode(bytes.subarray(4)));
    }
    const number = view.getInt32(0, true);
    if (number < this.min || number > this.max) {
      throw ParameterWriter.unverified("A stored integer is outside the verified bounds for its formula type.");
    }
    return ParameterFormulaEvaluator.value(number, this.unit, this.kind);
  }

  encode(value: FormulaValue): Uint8Array {
    if (value.kind !== this.kind || value.unit !== this.formulaUnit) {
      throw ParameterWriter.unverified("A formula result has incompatible storage or units.");
    }
    if (this.storage === StorageType.Double) return ParameterWriter.encodeDouble(value.number);
    if (this.storage === StorageType.String) {
      const text = value.text;
      if (text === null) throw ParameterWriter.unverified("The text formula does not have a verified value.");
      ParameterWriter.validateText(text);
      return ParameterWriter.encodeText(text);
    }
    const number = ParameterFormulaEvaluator.round(value.number);
    if (number < this.min || number > this.max) {
      throw new RvtWriteRefused("invalid-parameter-value", "A recalculated integer exceeds its definition bounds.");
    }
    const bytes = new Uint8Array(4);
    new DataView(bytes.buffer).setInt32(0, number, true);
    return bytes;
  }
}
