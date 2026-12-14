/**
 * The .NET number parsing, rounding and formatting that RvtIO's writers rely on, reproduced
 * bit for bit for the inputs they use: `double.TryParse` with `NumberStyles.Float`,
 * `Math.Round(double, int, MidpointRounding.AwayFromZero)` and `Math.Round(double)` (to even),
 * the standard formats "R", "F", "N" and "D", and the custom formats RvtIO builds
 * ("0", "#,0", "0.##", "00", "00.000", ...), on .NET 8 or later (RvtIO runs on .NET 10).
 *
 * Checked against .NET 10 by `tests/rvtio-parameter-measurement.test.ts`, whose vectors
 * were produced by `dotnet` itself. A double is expanded to its exact decimal value with
 * BigInt arithmetic, so every rounding step works on the value .NET works on:
 * - "F" and "N": correctly rounded to the requested decimals, an exact tie going to the even
 *   digit (.NET's Dragon4 with a cutoff);
 * - custom formats: first 15 significant digits (correctly rounded, ties to even), then the
 *   digit buffer is rounded half up to the pattern's decimals;
 * - "R": the shortest text that reads back as the number, in exponent form when the decimal
 *   point lies more than 17 digits to the right or more than 3 zeros to the left.
 * A negative value keeps its sign even when it rounds to zero ("-0.00"), as in .NET.
 */

/** The parts of a .NET `NumberFormatInfo` the writers use. */
export type NumberFormat = {
  readonly decimalSeparator: string;
  readonly groupSeparator: string;
  readonly groupSizes: readonly number[];
};

/** `NumberFormatInfo.InvariantInfo`. */
export const INVARIANT: NumberFormat = Object.freeze({ decimalSeparator: ".", groupSeparator: ",", groupSizes: Object.freeze([3]) });

// ---------------------------------------------------------------------------------------------
// Bits

const scratch = new DataView(new ArrayBuffer(8));

export function doubleToBits(value: number): bigint {
  scratch.setFloat64(0, value, true);
  return scratch.getBigInt64(0, true);
}

export function bitsToDouble(bits: bigint): number {
  scratch.setBigInt64(0, BigInt.asIntN(64, bits), true);
  return scratch.getFloat64(0, true);
}

/** `Math.BitIncrement`. */
export function bitIncrement(x: number): number {
  if (Number.isNaN(x) || x === Infinity) return x;
  if (x === -Infinity) return -Number.MAX_VALUE;
  if (x === 0) return Number.MIN_VALUE;
  const bits = doubleToBits(x);
  return bitsToDouble(x > 0 ? bits + 1n : bits - 1n);
}

/** `Math.BitDecrement`. */
export function bitDecrement(x: number): number {
  if (Number.isNaN(x) || x === -Infinity) return x;
  if (x === Infinity) return Number.MAX_VALUE;
  if (x === 0) return -Number.MIN_VALUE;
  const bits = doubleToBits(x);
  return bitsToDouble(x > 0 ? bits - 1n : bits + 1n);
}

/** `Math.CopySign`. */
export function copySign(x: number, y: number): number {
  const negative = y < 0 || Object.is(y, -0) || (Number.isNaN(y) && doubleToBits(y) < 0n);
  const magnitude = Math.abs(x);
  return negative ? -magnitude : magnitude;
}

/** `Math.ILogB`. */
export function iLogB(x: number): number {
  if (Number.isNaN(x)) return 0x7fffffff;
  if (x === 0) return -0x80000000;
  if (!Number.isFinite(x)) return 0x7fffffff;
  const exponent = Number((doubleToBits(Math.abs(x)) >> 52n) & 0x7ffn);
  if (exponent !== 0) return exponent - 1023;
  // subnormal
  let m = doubleToBits(Math.abs(x)) & 0xfffffffffffffn;
  let e = -1022;
  while ((m & 0x10000000000000n) === 0n) {
    m <<= 1n;
    e -= 1;
  }
  return e;
}

/** `Math.ScaleB`: x * 2^n, correctly rounded. */
export function scaleB(x: number, n: number): number {
  let result = x;
  let remaining = n;
  // Multiplying by exact powers of two is exact until the result leaves the normal range; the
  // last step rounds once, as ScaleB does.
  while (remaining > 1023) {
    result *= 2 ** 1023;
    remaining -= 1023;
    if (!Number.isFinite(result)) return result;
  }
  while (remaining < -1022) {
    if (remaining >= -1022 - 53) break;
    result *= 2 ** -1022;
    remaining += 1022;
    if (result === 0) return result;
  }
  if (remaining >= -1022) return result * 2 ** remaining;
  // remaining in [-1075, -1023): split so that only the last multiplication rounds
  return result * 2 ** -1022 * 2 ** (remaining + 1022);
}

/** `Math.Round(double)`: to the nearest integer, a tie to the even one. */
export function roundToEven(x: number): number {
  if (!Number.isFinite(x)) return x;
  const floor = Math.floor(x);
  const diff = x - floor;
  let result: number;
  if (diff < 0.5) result = floor;
  else if (diff > 0.5) result = floor + 1;
  else result = floor % 2 === 0 ? floor : floor + 1;
  return result === 0 ? copySign(0, x) : result;
}

/** `Math.Truncate`. */
export function truncate(x: number): number {
  const t = Math.trunc(x);
  return t === 0 ? copySign(0, x) : t;
}

const ROUND_POWER10 = [1e0, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10, 1e11, 1e12, 1e13, 1e14, 1e15];

/** `Math.Round(value, digits, MidpointRounding.AwayFromZero)` of .NET 8 and later. */
export function roundAwayFromZero(value: number, digits: number): number {
  if (!Number.isInteger(digits) || digits < 0 || digits > 15) throw new RangeError("digits");
  if (Math.abs(value) < 1e16) {
    const power10 = ROUND_POWER10[digits]!;
    let scaled = value * power10;
    scaled = truncate(scaled + copySign(bitDecrement(0.5), scaled));
    return scaled / power10;
  }
  return value;
}

// ---------------------------------------------------------------------------------------------
// Exact decimal expansion

/** value = 0.d1 d2 d3 ... x 10^scale, digits without leading or trailing zeros ("" for zero). */
type Decimal = { negative: boolean; digits: string; scale: number };

function exactDecimal(value: number): Decimal {
  const negative = value < 0 || Object.is(value, -0);
  const x = Math.abs(value);
  if (x === 0) return { negative, digits: "", scale: 0 };
  const bits = doubleToBits(x);
  const biased = Number((bits >> 52n) & 0x7ffn);
  let mantissa = bits & 0xfffffffffffffn;
  let exponent: number;
  if (biased === 0) exponent = -1074;
  else {
    mantissa |= 0x10000000000000n;
    exponent = biased - 1075;
  }
  let text: string;
  let pointFromRight: number;
  if (exponent >= 0) {
    text = (mantissa << BigInt(exponent)).toString();
    pointFromRight = 0;
  } else {
    text = (mantissa * 5n ** BigInt(-exponent)).toString();
    pointFromRight = -exponent;
  }
  const scale = text.length - pointFromRight;
  return { negative, digits: stripZeros(text), scale };
}

function stripZeros(text: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === "0") end -= 1;
  let start = 0;
  while (start < end && text[start] === "0") start += 1;
  return text.slice(start, end);
}

/** Increments a digit string (no carry out of position 0 is lost: returns the new scale shift). */
function increment(digits: string): { digits: string; carry: boolean } {
  const chars = digits.split("");
  let i = chars.length - 1;
  while (i >= 0) {
    if (chars[i] === "9") {
      chars[i] = "0";
      i -= 1;
    } else {
      chars[i] = String.fromCharCode(chars[i]!.charCodeAt(0) + 1);
      return { digits: chars.join(""), carry: false };
    }
  }
  return { digits: "1" + chars.join(""), carry: true };
}

/**
 * Keeps `keep` digits of an exact decimal (keep may be 0 or negative), rounding the rest:
 * "even" rounds correctly with a tie to the even digit; "half-up" looks only at the first
 * dropped digit.
 */
function roundDecimal(d: Decimal, keep: number, mode: "even" | "half-up"): Decimal {
  if (keep >= d.digits.length) return d;
  if (keep < 0) return { negative: d.negative, digits: "", scale: d.scale };
  const kept = d.digits.slice(0, keep);
  const first = d.digits.charCodeAt(keep) - 48;
  let up: boolean;
  if (mode === "half-up") up = first >= 5;
  else if (first > 5) up = true;
  else if (first < 5) up = false;
  else {
    const restNonZero = d.digits.length > keep + 1; // digits carry no trailing zeros
    if (restNonZero) up = true;
    else {
      const last = keep === 0 ? 0 : kept.charCodeAt(keep - 1) - 48;
      up = last % 2 === 1;
    }
  }
  if (!up) return { negative: d.negative, digits: stripZeros(kept), scale: d.scale };
  if (keep === 0) return { negative: d.negative, digits: "1", scale: d.scale + 1 };
  const next = increment(kept);
  return { negative: d.negative, digits: stripZeros(next.digits), scale: d.scale + (next.carry ? 1 : 0) };
}

/** The decimal rounded to `decimals` places after the point. */
function roundToDecimals(d: Decimal, decimals: number, mode: "even" | "half-up"): Decimal {
  return roundDecimal(d, d.scale + decimals, mode);
}

// ---------------------------------------------------------------------------------------------
// Rendering

function integerPart(d: Decimal): string {
  if (d.scale <= 0 || d.digits === "") return "";
  return d.digits.slice(0, d.scale).padEnd(d.scale, "0");
}

function fractionPart(d: Decimal, count: number): string {
  let text = "";
  for (let i = 0; i < count; i += 1) {
    const index = d.scale + i;
    text += index >= 0 && index < d.digits.length ? d.digits[index] : "0";
  }
  return text;
}

function group(integer: string, format: NumberFormat): string {
  const sizes = format.groupSizes;
  if (sizes.length === 0) return integer;
  const parts: string[] = [];
  let end = integer.length;
  let index = 0;
  let size = sizes[0]!;
  while (end > 0) {
    if (size === 0) {
      parts.unshift(integer.slice(0, end));
      break;
    }
    const start = Math.max(0, end - size);
    parts.unshift(integer.slice(start, end));
    end = start;
    if (index < sizes.length - 1) {
      index += 1;
      size = sizes[index]!;
    }
  }
  return parts.join(format.groupSeparator);
}

/** `value.ToString("F<decimals>")` or, with grouping, `"N<decimals>"`. */
export function formatFixed(value: number, decimals: number, format: NumberFormat, grouping = false): string {
  if (Number.isNaN(value)) return "NaN";
  if (!Number.isFinite(value)) return value > 0 ? "Infinity" : "-Infinity";
  const d = roundToDecimals(exactDecimal(value), decimals, "even");
  let integer = integerPart(d) || "0";
  if (grouping) integer = group(integer, format);
  const fraction = fractionPart(d, decimals);
  return (d.negative ? "-" : "") + integer + (decimals > 0 ? format.decimalSeparator + fraction : "");
}

/** `value.ToString("R")` (shortest round trip). */
export function formatRoundTrip(value: number, format: NumberFormat): string {
  if (Number.isNaN(value)) return "NaN";
  if (!Number.isFinite(value)) return value > 0 ? "Infinity" : "-Infinity";
  const negative = value < 0 || Object.is(value, -0);
  if (value === 0) return negative ? "-0" : "0";
  const [mantissa, exponentText] = Math.abs(value).toExponential().split("e") as [string, string];
  const digits = mantissa.replace(".", "");
  const exponent = Number(exponentText);
  const scale = exponent + 1;
  const sign = negative ? "-" : "";
  if (scale > 17 || scale < -3) {
    const rest = digits.slice(1);
    const e = exponent < 0 ? "-" + String(-exponent).padStart(2, "0") : "+" + String(exponent).padStart(2, "0");
    return sign + digits[0] + (rest ? format.decimalSeparator + rest : "") + "E" + e;
  }
  const d: Decimal = { negative, digits, scale };
  const integer = integerPart(d) || "0";
  const fractionDigits = Math.max(0, digits.length - scale);
  return sign + integer + (fractionDigits > 0 ? format.decimalSeparator + fractionPart(d, fractionDigits) : "");
}

/** An integer's `ToString("D")`, or with grouping `ToString("N0")`. */
export function formatInteger(value: bigint | number, format: NumberFormat, grouping = false): string {
  const n = BigInt(value);
  const negative = n < 0n;
  let text = (negative ? -n : n).toString();
  if (grouping) text = group(text, format);
  return (negative ? "-" : "") + text;
}

/** An integer's custom format of zeros only ("00"): at least that many digits. */
export function formatIntegerPadded(value: bigint | number, width: number): string {
  const n = BigInt(value);
  const negative = n < 0n;
  return (negative ? "-" : "") + (negative ? -n : n).toString().padStart(width, "0");
}

/**
 * A double's custom format of the shape RvtIO builds: an integer part of "0"s, optionally
 * "#,0" (grouping), then optionally "." and "0"s followed by "#"s. Examples: "0", "#,0",
 * "0.##", "#,0.###", "00", "00.000".
 */
export function formatCustom(value: number, pattern: string, format: NumberFormat): string {
  const match = /^(#,)?(0+)(?:\.(0*)(#*))?$/.exec(pattern);
  if (!match) throw new Error(`Unsupported custom format ${pattern}`);
  if (Number.isNaN(value)) return "NaN";
  if (!Number.isFinite(value)) return value > 0 ? "Infinity" : "-Infinity";
  const grouping = match[1] !== undefined;
  const minInteger = match[2]!.length;
  const minFraction = (match[3] ?? "").length;
  const maxFraction = minFraction + (match[4] ?? "").length;
  // .NET reads a double for a custom format with 15 significant digits.
  const exact = exactDecimal(value);
  const significant = roundDecimal(exact, 15, "even");
  const d = roundToDecimals(significant, maxFraction, "half-up");
  let integer = integerPart(d).padStart(minInteger, "0");
  if (grouping) integer = group(integer, format);
  let fraction = fractionPart(d, maxFraction);
  while (fraction.length > minFraction && fraction.endsWith("0")) fraction = fraction.slice(0, -1);
  return (d.negative ? "-" : "") + integer + (fraction ? format.decimalSeparator + fraction : "");
}

// ---------------------------------------------------------------------------------------------
// Parsing

/** `char.IsWhiteSpace`. */
export function isDotnetWhiteSpace(c: string): boolean {
  const code = c.charCodeAt(0);
  if ((code >= 0x09 && code <= 0x0d) || code === 0x20 || code === 0x85 || code === 0xa0) return true;
  if (code < 0x1680) return false;
  return code === 0x1680 || (code >= 0x2000 && code <= 0x200a) || code === 0x2028 || code === 0x2029 || code === 0x202f
    || code === 0x205f || code === 0x3000;
}

/** `string.Trim()` / `ReadOnlySpan<char>.Trim()`. */
export function dotnetTrim(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && isDotnetWhiteSpace(text[start]!)) start += 1;
  while (end > start && isDotnetWhiteSpace(text[end - 1]!)) end -= 1;
  return text.slice(start, end);
}

const ESCAPE = /[.*+?^${}()|[\]\\]/g;

/**
 * `double.TryParse(text, NumberStyles.Float, format)`: leading and trailing white space
 * (tab to carriage return, space), an optional leading sign, digits with the format's
 * decimal separator and an optional exponent. Returns null when .NET would return false;
 * infinity and NaN symbols, and overflow to infinity, parse as in .NET.
 */
export function tryParseDouble(text: string, format: NumberFormat = INVARIANT): number | null {
  const white = "[\\t\\n\\v\\f\\r ]*";
  const separator = format.decimalSeparator.replace(ESCAPE, "\\$&");
  const number = new RegExp(`^${white}([+-]?)(?:([0-9]+)(?:${separator}([0-9]*))?|${separator}([0-9]+))(?:[eE]([+-]?[0-9]+))?${white}$`);
  const match = number.exec(text);
  if (match) {
    const integer = match[2] ?? "";
    const fraction = match[3] ?? match[4] ?? "";
    const exponent = match[5] ?? "0";
    const parsed = Number(`${match[1] === "-" ? "-" : ""}${integer || "0"}.${fraction || "0"}e${clampExponent(exponent)}`);
    return parsed;
  }
  const symbols = new RegExp(`^${white}([+-]?)(Infinity|NaN)${white}$`, "i");
  const special = symbols.exec(text);
  if (special) {
    const word = special[2]!.toLowerCase();
    if (word === "nan") return bitsToDouble(-2251799813685248n); // .NET's NaN
    return special[1] === "-" ? -Infinity : Infinity;
  }
  return null;
}

function clampExponent(text: string): string {
  const negative = text.startsWith("-");
  const digits = text.replace(/^[+-]/, "").replace(/^0+(?=.)/, "");
  if (digits.length > 6) return negative ? "-999999" : "999999";
  return (negative ? "-" : "") + digits;
}

/** `long.TryParse(text, NumberStyles.None, InvariantCulture)`: ASCII digits only, within long's range. */
export function tryParseLongNone(text: string | null | undefined): bigint | null {
  if (text === null || text === undefined || !/^[0-9]+$/.test(text)) return null;
  const value = BigInt(text);
  return value <= 0x7fffffffffffffffn ? value : null;
}
