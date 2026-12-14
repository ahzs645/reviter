/**
 * Evaluating the formulas of family and global parameters, so that a write can recompute
 * and verify every dependent value.
 *
 * Port of RvtIO `src/RvtIO/Writing/ParameterFormulaEvaluator.cs` (MIT, copyright (c) 2026
 * mahach666; see THIRD-PARTY-NOTICES.md). The arithmetic is IEEE double, as in .NET. The
 * transcendental functions (sin, cos, tan, asin, acos, atan, exp, log, log10, pow) come from
 * the JavaScript engine rather than the C library .NET calls, so a result can differ from
 * RvtIO's in its last bit. RvtIO compares formula results bit for bit with the values Revit
 * stored and refuses the edit when they differ, so such a difference can turn a write RvtIO
 * makes into a refusal, or the reverse; it can never write a wrong value.
 */

import { UnitType } from "./built-ins.ts";
import { bitDecrement, bitIncrement, doubleToBits, iLogB, roundToEven, scaleB, truncate } from "./dotnet-number.ts";
import * as ParameterMeasurement from "./parameter-measurement.ts";
import * as ParameterWriter from "./parameter-writer.ts";
import { RvtWriteRefused } from "../source.ts";
import { ALL_ITEMS_KEY_PREFIX, CaptureKind, type Capture, type Walk, type WideBlockWalker } from "./wide-block-walker.ts";
import type { SchemaClass, SchemaField } from "./tf-schema.ts";

/** The same bounded recursion covers both expression nodes and references to other global parameters. */
export const MAX_DEPTH = 40;
const COMPARISON_TOLERANCE = 1e-9;
/** Revit retains the current result when an exponentiation would exceed this magnitude. */
const MAXIMUM_EXPONENTIAL_RESULT = 1e30;
/** Revit's pi() is stored with this precision, including when it is multiplied by another parameter. */
const REVIT_PI = 3.14159265358979;
const ARGUMENTS = ALL_ITEMS_KEY_PREFIX + "FunctionExpression.m_subexpressions";

export const ValueKind = { Number: 0, Boolean: 1, Text: 2 } as const;
export type ValueKind = (typeof ValueKind)[keyof typeof ValueKind];

/** `ParameterFormulaEvaluator.Value`. */
export type Value = { readonly number: number; readonly unit: UnitType; readonly kind: ValueKind; readonly text: string | null };

export function value(number: number, unit: UnitType = UnitType.UT_Number, kind: ValueKind = ValueKind.Number,
  text: string | null = null): Value {
  return { number, unit, kind, text };
}

export const Value = {
  boolean: (flag: boolean): Value => value(flag ? 1 : 0, UnitType.UT_Number, ValueKind.Boolean),
  string: (text: string): Value => value(0, UnitType.UT_Number, ValueKind.Text, text),
};

/** `ParameterFormulaEvaluator.Linear`. */
export type Linear = { readonly inputId: bigint; readonly scale: number; readonly offset: Value; readonly exactScaling: boolean };

export const Linear = {
  input: (id: bigint, unit: UnitType): Linear => ({ inputId: id, scale: 1, offset: value(0, unit), exactScaling: true }),
};

const BinaryOperator = { Add: 1, Subtract: 2, Multiply: 3, Divide: 4, RaiseToPower: 5, Equal: 6, Greater: 7, Less: 8 } as const;
type BinaryOperator = (typeof BinaryOperator)[keyof typeof BinaryOperator];

const Fn = {
  Sin: 1, Cos: 2, Tan: 3, Asin: 4, Acos: 5, Atan: 6, Exp: 7, Log: 8, Sqrt: 9,
  If: 10, Or: 11, And: 12, Not: 13, Abs: 14, Pi: 16, Round: 18, RoundUp: 19, RoundDown: 20, Ln: 22,
} as const;

export function captureKey(declaring: SchemaClass, field: SchemaField): string | null {
  const d = declaring.name;
  const f = field.name;
  if ((d === "BinaryOperatorExpression" && (f === "m_binaryOperator" || f === "m_pLeftSubexpression" || f === "m_pRightSubexpression"))
    || (d === "UnaryOperatorExpression" && (f === "m_unaryOperator" || f === "m_pSubexpression"))
    || (d === "ParenExpression" && f === "m_pSubexpression")
    || (d === "NumberConstantExpression" && (f === "m_value" || f === "m_unitType" || f === "m_specTypeId"))
    || (d === "StringConstantExpression" && f === "m_value")
    || (d === "FunctionExpression" && f === "m_function")) return d + "." + f;
  if (d === "FunctionExpression" && f === "m_subexpressions") return ARGUMENTS;
  return null;
}

/** A null result means the current inputs make Revit keep the formula's stored value. */
export function evaluate(walker: WideBlockWalker, walk: Walk, expression: Capture, depth: number,
  resolve: (id: bigint, depth: number) => Value | null): Value | null {
  const field = (slot: number, key: string, kind: CaptureKind) => readField(walk, slot, key, kind);
  const child = (parent: number, key: string) => childSlot(field(parent, key, CaptureKind.PointerClass), walk);

  const visit = (slot: number, remaining: number): Value | null => {
    if (remaining <= 0) throw ParameterWriter.unverified("The formula dependency depth exceeds the verified limit.");
    switch (walker.class(walk.queue[slot]!)?.name) {
      case "ParameterExpression":
        return resolve(field(slot, "formula-reference", CaptureKind.Integer).integer, remaining - 1);
      case "NumberConstantExpression":
        return readNumber(walk, slot);
      case "StringConstantExpression": {
        const text = field(slot, "StringConstantExpression.m_value", CaptureKind.Text).text;
        if (text === null) throw unsupported();
        return Value.string(text);
      }
      case "ParenExpression":
        return visit(child(slot, "ParenExpression.m_pSubexpression"), remaining - 1);
      case "UnaryOperatorExpression": {
        if (field(slot, "UnaryOperatorExpression.m_unaryOperator", CaptureKind.Integer).integer !== 1n) throw unsupported();
        const operand = visit(child(slot, "UnaryOperatorExpression.m_pSubexpression"), remaining - 1);
        if (operand === null) return null;
        if (operand.kind !== ValueKind.Number) throw unsupported();
        return { ...operand, number: -operand.number };
      }
      case "BinaryOperatorExpression": {
        const operation = field(slot, "BinaryOperatorExpression.m_binaryOperator", CaptureKind.Integer).integer;
        if (operation < 1n || operation > 8n) throw unsupported();
        const left = visit(child(slot, "BinaryOperatorExpression.m_pLeftSubexpression"), remaining - 1);
        const right = visit(child(slot, "BinaryOperatorExpression.m_pRightSubexpression"), remaining - 1);
        return left !== null && right !== null ? calculate(Number(operation) as BinaryOperator, left, right, true) : null;
      }
      case "FunctionExpression":
        return evaluateFunction(slot, remaining);
      default:
        throw unsupported();
    }
  };

  const evaluateFunction = (slot: number, remaining: number): Value | null => {
    const function_ = field(slot, "FunctionExpression.m_function", CaptureKind.Integer).integer;
    let arity: number;
    switch (function_) {
      case BigInt(Fn.Pi): arity = 0; break;
      case BigInt(Fn.If): arity = 3; break;
      case BigInt(Fn.And): case BigInt(Fn.Or): arity = 2; break;
      case BigInt(Fn.Sin): case BigInt(Fn.Cos): case BigInt(Fn.Tan): case BigInt(Fn.Asin): case BigInt(Fn.Acos):
      case BigInt(Fn.Atan): case BigInt(Fn.Exp): case BigInt(Fn.Log): case BigInt(Fn.Ln): case BigInt(Fn.Sqrt):
      case BigInt(Fn.Abs): case BigInt(Fn.Not): case BigInt(Fn.Round): case BigInt(Fn.RoundUp): case BigInt(Fn.RoundDown):
        arity = 1;
        break;
      default:
        throw unsupported();
    }
    if (field(slot, ARGUMENTS + "#", CaptureKind.Integer).integer !== BigInt(arity)) throw unsupported();
    const fn = Number(function_);
    if (fn === Fn.Pi) return value(REVIT_PI);
    const children = Array.from({ length: arity }, (_, i) => child(slot, ARGUMENTS + "@" + i));
    const argumentAt = (index: number) => visit(children[index]!, remaining - 1);

    const argument = argumentAt(0);
    if (argument === null) return null;
    if (fn === Fn.If) return argumentAt(asBoolean(argument) ? 1 : 2);
    if (fn === Fn.And && !asBoolean(argument)) return Value.boolean(false);
    if (fn === Fn.Or && asBoolean(argument)) return Value.boolean(true);
    if (fn === Fn.And || fn === Fn.Or) {
      const right = argumentAt(1);
      return right !== null ? Value.boolean(asBoolean(right)) : null;
    }
    if (fn === Fn.Not) return Value.boolean(!asBoolean(argument));
    if (argument.kind === ValueKind.Number) return calculateFunction(fn, argument);
    throw unsupported();
  };

  return visit(childSlot(expression, walk), depth);
}

export function readLinear(walker: WideBlockWalker, walk: Walk, expression: Capture, depth: number,
  resolve: (id: bigint, depth: number) => Linear): Linear {
  const child = (parent: number, key: string) => childSlot(readField(walk, parent, key, CaptureKind.PointerClass), walk);

  // This range keeps affine evaluations on 32-bit integer inputs exact in the binary mantissa.
  const exactBinaryCoefficient = (x: number): boolean => {
    const scaled = scaleB(x, 12);
    return Math.abs(x) <= 256 && scaled === truncate(scaled);
  };

  const visit = (slot: number, remaining: number): Linear => {
    if (remaining <= 0) throw unsupported();
    const name = walker.class(walk.queue[slot]!)?.name;
    switch (name) {
      case "ParameterExpression":
        return resolve(readField(walk, slot, "formula-reference", CaptureKind.Integer).integer, remaining - 1);
      case "NumberConstantExpression":
        return { inputId: 0n, scale: 0, offset: readNumber(walk, slot), exactScaling: true };
      case "ParenExpression":
        return visit(child(slot, "ParenExpression.m_pSubexpression"), remaining - 1);
      case "UnaryOperatorExpression":
        if (readField(walk, slot, "UnaryOperatorExpression.m_unaryOperator", CaptureKind.Integer).integer === 1n) {
          const operand = visit(child(slot, "UnaryOperatorExpression.m_pSubexpression"), remaining - 1);
          return { ...operand, scale: -operand.scale, offset: { ...operand.offset, number: -operand.offset.number } };
        }
        throw unsupported();
      case "BinaryOperatorExpression": {
        const operation = Number(readField(walk, slot, "BinaryOperatorExpression.m_binaryOperator", CaptureKind.Integer).integer);
        const left = visit(child(slot, "BinaryOperatorExpression.m_pLeftSubexpression"), remaining - 1);
        const right = visit(child(slot, "BinaryOperatorExpression.m_pRightSubexpression"), remaining - 1);
        if (operation < BinaryOperator.Add || operation > BinaryOperator.Divide
          || (right.inputId !== 0n && (left.inputId !== 0n || operation === BinaryOperator.Divide))) throw unsupported();

        // Direct assignments to formula results have separate verification requirements.
        const offset = calculate(operation as BinaryOperator, left.offset, right.offset, false);
        if (offset === null) throw unsupported();
        if (left.inputId === 0n && right.inputId === 0n) return { inputId: 0n, scale: 0, offset, exactScaling: true };

        const [variable, constant] = left.inputId !== 0n ? [left, right] : [right, left];
        const factor = constant.offset.number;
        let scale: number;
        switch (operation) {
          case BinaryOperator.Add: scale = variable.scale; break;
          case BinaryOperator.Subtract: scale = left.inputId !== 0n ? variable.scale : -variable.scale; break;
          case BinaryOperator.Multiply: scale = variable.scale * factor; break;
          case BinaryOperator.Divide: scale = variable.scale / factor; break;
          default: throw unsupported();
        }
        if (!exactBinaryCoefficient(scale) || !exactBinaryCoefficient(offset.number)) throw unsupported();
        const exactScaling = variable.exactScaling && (operation === BinaryOperator.Multiply || operation === BinaryOperator.Divide
          ? scaleB(1, iLogB(Math.abs(factor))) === Math.abs(factor) : factor === 0);
        return { inputId: variable.inputId, scale, offset, exactScaling };
      }
      default:
        throw unsupported();
    }
  };

  return visit(childSlot(expression, walk), depth);
}

function readNumber(walk: Walk, slot: number): Value {
  const number = readField(walk, slot, "NumberConstantExpression.m_value", CaptureKind.Real).real;
  const unit = Number.isFinite(number) ? ParameterMeasurement.spec(walk, slot, "NumberConstantExpression", false, true) : null;
  if (unit === null) throw unsupported();
  return value(number, unit);
}

function readField(walk: Walk, slot: number, key: string, kind: CaptureKind): Capture {
  const found = walk.captures.filter((c) => c.queueIndex === slot && c.key === key);
  if (found.length === 1 && found[0]!.kind === kind) return found[0]!;
  throw unsupported();
}

export function childSlot(pointer: Capture, walk: Walk): number {
  const child = pointer.queuePosition;
  if (pointer.kind !== CaptureKind.PointerClass || child < 0 || child <= pointer.queueIndex
    || child >= walk.queue.length || pointer.integer <= 0n || BigInt(walk.queue[child]!) !== pointer.integer) throw unsupported();
  return child;
}

function asBoolean(v: Value): boolean {
  if (v.kind === ValueKind.Boolean) return v.number !== 0;
  throw unsupported();
}

// The callers compare these results bit for bit with the values Revit stored. A transcendental result whose last bit differs
// between the math library and Revit's makes that comparison fail, so the edit is refused and never written wrong.
function calculateFunction(fn: number, argument: Value): Value | null {
  const number = argument.number;
  const unit = argument.unit;
  const N = UnitType.UT_Number;
  let result: Value | null;
  if (fn === Fn.Abs) result = { ...argument, number: Math.abs(number) };
  else if (fn === Fn.Sqrt && unit === N && number >= 0) result = value(Math.sqrt(number));
  else if (fn === Fn.Sqrt && unit === UnitType.UT_Area && number >= 0) result = value(Math.sqrt(number), UnitType.UT_Length);
  else if (fn === Fn.Exp && unit === N) result = exponentialResult(Math.exp(number), N);
  else if (fn === Fn.Log && unit === N && number >= COMPARISON_TOLERANCE) result = value(Math.log10(number));
  else if (fn === Fn.Ln && unit === N && number >= COMPARISON_TOLERANCE) result = value(Math.log(number));
  else if (fn === Fn.Sin && unit === UnitType.UT_Angle) result = value(Math.sin(number));
  else if (fn === Fn.Cos && unit === UnitType.UT_Angle) result = value(Math.cos(number));
  else if (fn === Fn.Tan && unit === UnitType.UT_Angle && Math.abs(Math.cos(number)) > COMPARISON_TOLERANCE) result = value(Math.tan(number));
  else if (fn === Fn.Asin && unit === N && Math.abs(number) <= 1) result = value(Math.asin(number), UnitType.UT_Angle);
  else if (fn === Fn.Acos && unit === N && Math.abs(number) <= 1) result = value(Math.acos(number), UnitType.UT_Angle);
  else if (fn === Fn.Atan && unit === N) result = value(Math.atan(number), UnitType.UT_Angle);
  else if (fn === Fn.Round && unit === N) result = value(round(number));
  else if (fn === Fn.RoundUp && unit === N) result = value(roundDirected(number, true));
  else if (fn === Fn.RoundDown && unit === N) result = value(roundDirected(number, false));
  else if ((fn === Fn.Sqrt && (unit === N || unit === UnitType.UT_Area))
    || ((fn === Fn.Log || fn === Fn.Ln || fn === Fn.Asin || fn === Fn.Acos) && unit === N)
    || (fn === Fn.Tan && unit === UnitType.UT_Angle)) result = null;
  else throw unsupported();
  return result !== null ? finite(result) : null;
}

// Assumption, not verified against Revit: a negative argument rounds like the stored integer results do (an exact half goes
// toward positive infinity), and roundup and rounddown are the ceiling and the floor, not rounding away from or toward zero.
export function round(x: number): number {
  const floor = Math.floor(x);
  if (x === floor) return x;
  verifyStableChange(x, floor + 0.5);
  return Math.floor(x + 0.5);
}

function roundDirected(x: number, up: boolean): number {
  verifyStableChange(x, roundToEven(x));
  return up ? Math.ceil(x) : Math.floor(x);
}

function calculate(operation: BinaryOperator, left: Value, right: Value, allowCompoundUnits: boolean): Value | null {
  if (left.kind !== ValueKind.Number || right.kind !== ValueKind.Number) throw unsupported();
  if (operation === BinaryOperator.Equal || operation === BinaryOperator.Greater || operation === BinaryOperator.Less) {
    if (left.unit !== right.unit) throw unsupported();
    if (left.number !== right.number) verifyStableChange(left.number, right.number);
    return Value.boolean(operation === BinaryOperator.Equal ? left.number === right.number
      : operation === BinaryOperator.Greater ? left.number > right.number : left.number < right.number);
  }

  let unit: UnitType | null;
  if ((operation === BinaryOperator.Add || operation === BinaryOperator.Subtract) && left.unit === right.unit) unit = left.unit;
  else if (operation === BinaryOperator.Multiply && left.unit === UnitType.UT_Number) unit = right.unit;
  else if ((operation === BinaryOperator.Multiply || operation === BinaryOperator.Divide) && right.unit === UnitType.UT_Number) {
    unit = left.unit;
  } else if (operation === BinaryOperator.Divide && left.unit === right.unit) unit = UnitType.UT_Number;
  else if (operation === BinaryOperator.Multiply) unit = linearUnit(addPowers(power(left.unit), power(right.unit)));
  else if (operation === BinaryOperator.Divide) unit = linearUnit(subtractPowers(power(left.unit), power(right.unit)));
  else if (operation === BinaryOperator.RaiseToPower && right.unit === UnitType.UT_Number) {
    if (left.unit === UnitType.UT_Number) unit = UnitType.UT_Number;
    else if (left.unit === UnitType.UT_Length && right.number === 2) unit = UnitType.UT_Area;
    else if (left.unit === UnitType.UT_Length && right.number === 3) unit = UnitType.UT_Volume;
    else if (left.unit === UnitType.UT_Area && right.number === 0.5) unit = UnitType.UT_Length;
    else unit = null;
  } else unit = null;
  if (unit === null && allowCompoundUnits) unit = compoundUnit(operation, left.unit, right.unit);
  if (unit === null) throw unsupported();

  if (operation === BinaryOperator.Divide && Math.abs(right.number) <= COMPARISON_TOLERANCE) return null;
  if (operation === BinaryOperator.RaiseToPower) return raiseToPower(left.number, right.number, unit);
  return finite(value(calculateNumber(operation, left.number, right.number), unit));
}

function finite(v: Value): Value {
  if (!Number.isFinite(v.number)) {
    throw new RvtWriteRefused("invalid-parameter-value", "The formula does not produce finite values.");
  }
  return v;
}

export function verifyStableChange(before: number, after: number): void {
  if (doubleToBits(before) === doubleToBits(after)) return;

  // Revit can suppress changes within its relative comparison tolerance, even after recomputing the expression.
  const magnitude = Math.abs(before) + Math.abs(after);
  if (!Number.isFinite(magnitude) || magnitude <= COMPARISON_TOLERANCE
    || Math.abs(after - before) <= bitIncrement(magnitude * COMPARISON_TOLERANCE)) {
    throw ParameterWriter.unverified("The numeric change cannot be verified against Revit's comparison tolerance.");
  }
}

export function isWithinVerifiedRelativeTolerance(before: number, after: number): boolean {
  const magnitude = Math.abs(before) + Math.abs(after);
  // Leave the values at the floating-point cutoff to the normal stability check.
  return Number.isFinite(magnitude) && magnitude > COMPARISON_TOLERANCE
    && Math.abs(after - before) < bitDecrement(magnitude * COMPARISON_TOLERANCE);
}

function compoundUnit(operation: BinaryOperator, left: UnitType, right: UnitType): UnitType | null {
  const T = UnitType;
  if (operation === BinaryOperator.Multiply && ((left === T.UT_MassDensity && right === T.UT_Volume)
    || (left === T.UT_Volume && right === T.UT_MassDensity))) return T.UT_Mass;
  if (operation === BinaryOperator.Multiply && ((left === T.UT_Speed && right === T.UT_TimeInterval)
    || (left === T.UT_TimeInterval && right === T.UT_Speed))) return T.UT_Length;
  if (operation === BinaryOperator.Divide && left === T.UT_Mass && right === T.UT_Volume) return T.UT_MassDensity;
  if (operation === BinaryOperator.Divide && left === T.UT_Mass && right === T.UT_MassDensity) return T.UT_Volume;
  if (operation === BinaryOperator.Divide && left === T.UT_Length && right === T.UT_TimeInterval) return T.UT_Speed;
  if (operation === BinaryOperator.Divide && left === T.UT_Length && right === T.UT_Speed) return T.UT_TimeInterval;
  return null;
}

function power(unit: UnitType): number | null {
  return unit === UnitType.UT_Length ? 1 : unit === UnitType.UT_Area ? 2 : unit === UnitType.UT_Volume ? 3 : null;
}

// int? arithmetic: null when either side is null.
function addPowers(a: number | null, b: number | null): number | null {
  return a === null || b === null ? null : a + b;
}

function subtractPowers(a: number | null, b: number | null): number | null {
  return a === null || b === null ? null : a - b;
}

function linearUnit(p: number | null): UnitType | null {
  return p === 1 ? UnitType.UT_Length : p === 2 ? UnitType.UT_Area : p === 3 ? UnitType.UT_Volume : null;
}

function calculateNumber(operation: BinaryOperator, left: number, right: number): number {
  switch (operation) {
    case BinaryOperator.Add: return left + right;
    case BinaryOperator.Subtract: return left - right;
    case BinaryOperator.Multiply: return left * right;
    case BinaryOperator.Divide: return left / right;
    default: throw unsupported();
  }
}

function raiseToPower(number: number, exponent: number, unit: UnitType): Value | null {
  if (number === 0 && exponent > 0) return value(0, unit);
  if (Math.abs(number) <= COMPARISON_TOLERANCE) throw unsupported();

  const result = dotnetPow(number, exponent);
  if (Number.isNaN(result)) throw unsupported();
  return result === 0 ? null : exponentialResult(result, unit);
}

/** `Math.Pow` special cases follow IEEE 754 in both runtimes; JavaScript differs only for a base of ±1 with an infinite or NaN exponent. */
function dotnetPow(x: number, y: number): number {
  if ((x === 1 || x === -1) && !Number.isFinite(y) && !Number.isNaN(y)) return 1;
  if (x === 1 && Number.isNaN(y)) return 1;
  return Math.pow(x, y);
}

function exponentialResult(x: number, unit: UnitType): Value | null {
  return Math.abs(x) <= MAXIMUM_EXPONENTIAL_RESULT ? value(x, unit) : null;
}

function unsupported(): RvtWriteRefused {
  return ParameterWriter.unverified("A dependent formula has an expression or units outside the verified write scope.");
}


/** `ParameterFormulaEvaluator.Linear.Input`. */
export const linearInput = Linear.input;
