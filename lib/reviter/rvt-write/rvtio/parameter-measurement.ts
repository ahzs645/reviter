/**
 * Numbers with units: reading a value the user typed ("2.5 m", "90 deg"), the spec of a
 * parameter definition, and the text Revit shows for a value in a family's metadata.
 *
 * Port of RvtIO `src/RvtIO/Writing/ParameterMeasurement.cs`, with `WideDocument.UnitOptions`
 * (`src/RvtIO/Parsing/WideDocument.cs`) and `UnitSchemaEvaluator.DisplayNameKey`
 * (`src/RvtIO/Parsing/UnitSchemaEvaluator.Display.cs`) (MIT, copyright (c) 2026 mahach666;
 * see THIRD-PARTY-NOTICES.md). .NET's number parsing and formatting come from
 * `dotnet-number.ts`, which is checked against .NET itself.
 */

import { UnitType } from "./built-ins.ts";
import {
  copySign,
  dotnetTrim,
  formatCustom,
  formatFixed,
  formatInteger,
  formatIntegerPadded,
  formatRoundTrip,
  INVARIANT,
  roundAwayFromZero,
  roundToEven,
  tryParseDouble,
  type NumberFormat,
} from "./dotnet-number.ts";
import { ALL_ITEMS_KEY_PREFIX, CaptureKind, type RecordValues, type Walk, type WideBlockWalker } from "./wide-block-walker.ts";

/** The DisplayUnitType values the table below uses. */
export const DisplayUnitType = {
  DUT_METERS: 0,
  DUT_CENTIMETERS: 1,
  DUT_MILLIMETERS: 2,
  DUT_DECIMAL_FEET: 3,
  DUT_FEET_FRACTIONAL_INCHES: 4,
  DUT_FRACTIONAL_INCHES: 5,
  DUT_DECIMAL_INCHES: 6,
  DUT_GENERAL: 7,
  DUT_SQUARE_FEET: 11,
  DUT_SQUARE_METERS: 12,
  DUT_CUBIC_FEET: 13,
  DUT_CUBIC_METERS: 14,
  DUT_DECIMAL_DEGREES: 15,
  DUT_DEGREES_AND_MINUTES: 16,
  DUT_PERCENTAGE: 19,
  DUT_KILOGRAMS_PER_CUBIC_METER: 28,
  DUT_METERS_PER_SECOND: 61,
  DUT_KILONEWTONS: 89,
  DUT_CURRENCY: 175,
  DUT_KILOGRAMS_MASS: 189,
  DUT_RADIANS: 214,
  DUT_SECONDS: 218,
} as const;

/** The UnitSymbolType values the legacy display reads. */
export const UnitSymbolType = {
  UST_NONE: 0,
  UST_FOOT_SINGLE_QUOTE: 302,
  UST_INCH_DOUBLE_QUOTE: 601,
  UST_SF: 1101,
  UST_CF: 1301,
  UST_DEGREE_SYMBOL: 1501,
  UST_RAD: 21401,
} as const;

const METRES_PER_FOOT = 0.3048;
const INTERNAL_FEET_PER_INCH = 0.08333333333333334; // Revit's stored conversion differs from 1.0 / 12.
const RADIANS_PER_DEGREE = 3.14159265358979 / 180; // The Revit API uses this precision for degree assignments.
const SPEC_PREFIX = "autodesk.spec.aec:";
const UNIT_PREFIX = "autodesk.unit.unit:";
const SYMBOL_PREFIX = "autodesk.unit.symbol:";
const FEET_FRACTIONAL_INCHES = "feetFractionalInches";
const FRACTIONAL_INCHES = "fractionalInches";
const DEGREES_MINUTES = "degreesMinutes";

/** `new NumberFormatInfo { NumberDecimalSeparator = "," }`. Compared by reference, as in RvtIO. */
const DECIMAL_COMMA: NumberFormat = Object.freeze({ decimalSeparator: ",", groupSeparator: ",", groupSizes: Object.freeze([3]) });

export const LEGACY_FORMATS = ALL_ITEMS_KEY_PREFIX + "legacy-unit-options";

type Unit = {
  spec: UnitType;
  input: string | null;
  forge: string;
  legacy: number | null;
  atom: string | null;
  toInternal: number;
  alternateAtom: string | null;
};
type MeasurableSpec = { unit: UnitType; forge: string; atom: string };

const ADDITIONAL_SPECS: MeasurableSpec[] = [
  { unit: UnitType.UT_Mass, forge: "autodesk.spec.aec.structural:mass", atom: "Mass" },
  { unit: UnitType.UT_Force, forge: "autodesk.spec.aec.structural:force", atom: "Force" },
  { unit: UnitType.UT_MassDensity, forge: SPEC_PREFIX + "massDensity", atom: "Mass Density" },
  { unit: UnitType.UT_Speed, forge: SPEC_PREFIX + "speed", atom: "Speed" },
  { unit: UnitType.UT_Slope, forge: SPEC_PREFIX + "slope", atom: "Slope" },
  { unit: UnitType.UT_TimeInterval, forge: SPEC_PREFIX + "time", atom: "Time" },
];

function unit(spec: UnitType, input: string | null, forge: string, legacy: number | null, atom: string | null, toInternal: number,
  alternateAtom: string | null = null): Unit {
  return { spec, input, forge, legacy, atom, toInternal, alternateAtom };
}

const UNITS: Unit[] = [
  unit(UnitType.UT_Length, "mm", "millimeters", DisplayUnitType.DUT_MILLIMETERS, "mm", 0.001 / METRES_PER_FOOT),
  unit(UnitType.UT_Length, "cm", "centimeters", DisplayUnitType.DUT_CENTIMETERS, "cm", 0.01 / METRES_PER_FOOT),
  unit(UnitType.UT_Length, "m", "meters", DisplayUnitType.DUT_METERS, "m", 1 / METRES_PER_FOOT),
  unit(UnitType.UT_Length, "ft", "feet", DisplayUnitType.DUT_DECIMAL_FEET, "'", 1, "ft"),
  unit(UnitType.UT_Length, "in", "inches", DisplayUnitType.DUT_DECIMAL_INCHES, "\"", INTERNAL_FEET_PER_INCH, "in"),
  unit(UnitType.UT_Length, null, FEET_FRACTIONAL_INCHES, DisplayUnitType.DUT_FEET_FRACTIONAL_INCHES, null, 1),
  unit(UnitType.UT_Length, null, FRACTIONAL_INCHES, DisplayUnitType.DUT_FRACTIONAL_INCHES, "\"", INTERNAL_FEET_PER_INCH),
  unit(UnitType.UT_Area, "m2", "squareMeters", DisplayUnitType.DUT_SQUARE_METERS, "m²", 1 / (METRES_PER_FOOT * METRES_PER_FOOT)),
  unit(UnitType.UT_Area, "ft2", "squareFeet", DisplayUnitType.DUT_SQUARE_FEET, "SF", 1, "ft²"),
  unit(UnitType.UT_Volume, "m3", "cubicMeters", DisplayUnitType.DUT_CUBIC_METERS, "m³",
    1 / (METRES_PER_FOOT * METRES_PER_FOOT * METRES_PER_FOOT)),
  unit(UnitType.UT_Volume, "ft3", "cubicFeet", DisplayUnitType.DUT_CUBIC_FEET, "CF", 1, "ft³"),
  unit(UnitType.UT_Angle, "deg", "degrees", DisplayUnitType.DUT_DECIMAL_DEGREES, "°", RADIANS_PER_DEGREE),
  unit(UnitType.UT_Angle, null, DEGREES_MINUTES, DisplayUnitType.DUT_DEGREES_AND_MINUTES, null, RADIANS_PER_DEGREE),
  unit(UnitType.UT_Angle, "rad", "radians", DisplayUnitType.DUT_RADIANS, "rad", 1),
  unit(UnitType.UT_Currency, "", "currency", DisplayUnitType.DUT_CURRENCY, "$", 1),
  unit(UnitType.UT_Mass, "kg", "kilograms", DisplayUnitType.DUT_KILOGRAMS_MASS, "kg", 1),
  unit(UnitType.UT_Force, "kN", "kilonewtons", DisplayUnitType.DUT_KILONEWTONS, "kN", 1000 / METRES_PER_FOOT),
  unit(UnitType.UT_MassDensity, "kg/m3", "kilogramsPerCubicMeter", DisplayUnitType.DUT_KILOGRAMS_PER_CUBIC_METER,
    "kg/m³", METRES_PER_FOOT * METRES_PER_FOOT * METRES_PER_FOOT),
  unit(UnitType.UT_Speed, "m/s", "metersPerSecond", DisplayUnitType.DUT_METERS_PER_SECOND, "m/s", 1 / METRES_PER_FOOT),
  unit(UnitType.UT_Slope, "%", "percentage", DisplayUnitType.DUT_PERCENTAGE, "%", 0.01),
  unit(UnitType.UT_TimeInterval, "s", "seconds", DisplayUnitType.DUT_SECONDS, "s", 1),
];

/** `UnitType.ToString()` without its "UT_" prefix, e.g. "Length". */
export function unitTypeName(value: UnitType): string {
  for (const [name, id] of Object.entries(UnitType)) if (id === value) return name.slice(3);
  return String(value);
}

/** `UnitSchemaEvaluator.DisplayNameKey`: a Forge type id without its version. */
export function displayNameKey(id: string): string {
  const at = id.indexOf("-");
  return at < 0 ? id : id.slice(0, at);
}

export function isAdditionalSpec(unit: UnitType | null | undefined): boolean {
  return unit !== null && unit !== undefined && ADDITIONAL_SPECS.some((spec) => spec.unit === unit);
}

/** `ParameterMeasurement.Spec`: the measurable spec of a parameter definition, or null. */
export function spec(definition: Walk, slot: number, declaringClass = "ParamDefValue", includeCurrency = false,
  includeAdditional = false): UnitType | null {
  const fields = definition.captures.filter((c) => c.queueIndex === slot && c.declaringClass === declaringClass
    && (c.field === "m_unitType" || c.field === "m_specTypeId"));
  if (fields.length !== 1) return null;
  const [field] = fields as [(typeof fields)[number]];
  if (field.field === "m_unitType" && field.kind === CaptureKind.Integer) {
    const legacy = field.integer;
    if (legacy >= 0n && legacy <= 4n) return Number(legacy) as UnitType;
    if (legacy === BigInt(UnitType.UT_Currency) && includeCurrency) return UnitType.UT_Currency;
    if (legacy >= 0n && legacy <= 0x7fffffffn && includeAdditional && isAdditionalSpec(Number(legacy) as UnitType)) {
      return Number(legacy) as UnitType;
    }
    return null;
  }
  if (field.field === "m_specTypeId" && field.text !== null) {
    const name = displayNameKey(field.text);
    switch (name) {
      case SPEC_PREFIX + "length": return UnitType.UT_Length;
      case SPEC_PREFIX + "area": return UnitType.UT_Area;
      case SPEC_PREFIX + "volume": return UnitType.UT_Volume;
      case SPEC_PREFIX + "angle": return UnitType.UT_Angle;
      case SPEC_PREFIX + "number": return UnitType.UT_Number;
    }
    if (name === "autodesk.spec.measurable:currency" && includeCurrency) return UnitType.UT_Currency;
    if (includeAdditional) {
      const matches = ADDITIONAL_SPECS.filter((entry) => entry.forge === name);
      if (matches.length > 1) throw new Error("Sequence contains more than one matching element");
      return matches[0]?.unit ?? null;
    }
    return null;
  }
  return null;
}

/**
 * How many internal units (feet, square feet, radians, ...) one of the unit `unitTypeId` is,
 * for a unit of the table above and for the general unit of a plain number; null for any other.
 */
export function internalPerUnit(unitTypeId: string): number | null {
  const key = displayNameKey(unitTypeId);
  if (!key.startsWith(UNIT_PREFIX)) return null;
  const name = key.slice(UNIT_PREFIX.length);
  if (name === "general") return 1;
  return UNITS.find((entry) => entry.forge === name)?.toInternal ?? null;
}

function singleOrDefault<T>(items: readonly T[], predicate: (item: T) => boolean): T | null {
  const found = items.filter(predicate);
  if (found.length > 1) throw new Error("Sequence contains more than one matching element");
  return found[0] ?? null;
}

/** `ParameterMeasurement.Parse`: the internal value of typed text, or null. */
export function parse(specType: UnitType, input: string): number | null {
  const text = dotnetTrim(input);
  if (specType === UnitType.UT_Number || specType === UnitType.UT_Currency) return readNumber(text);
  const separator = Math.max(text.lastIndexOf(" "), text.lastIndexOf("\t"));
  if (separator < 0) return null;
  const number = readNumber(text.slice(0, separator));
  if (number === null) return null;
  const suffix = text.slice(separator + 1).replaceAll("²", "2").replaceAll("³", "3").replaceAll("°", "deg");
  const found = singleOrDefault(UNITS, (entry) => entry.spec === specType && entry.input === suffix);
  if (found === null) return null;
  const value = number * found.toInternal;
  return Number.isFinite(value) ? value : null;
}

function readNumber(text: string, format: NumberFormat | null = null): number | null {
  const value = tryParseDouble(text, format ?? INVARIANT);
  return value !== null && Number.isFinite(value) ? value : null;
}

/**
 * The shortest text that reads back as the number, or null when that text is in exponent
 * notation: how Revit writes such a value into the family metadata has not been verified.
 */
export function plainNumber(value: number, format: NumberFormat): string | null {
  const text = formatRoundTrip(value, format);
  return text.includes("E") ? null : text;
}

/** `ParameterMeasurement.DisplayValue`. */
export class DisplayValue {
  readonly type: string;
  readonly unit: string | null;
  readonly symbol: string;
  readonly before: number;
  readonly after: string;
  readonly format: NumberFormat;
  readonly alternateUnit: string | null;
  readonly exactBefore: string | null;
  readonly inchSuffixWithoutUnit: boolean;

  constructor(type: string, unit: string | null, symbol: string, before: number, after: string, format: NumberFormat,
    alternateUnit: string | null = null, exactBefore: string | null = null, inchSuffixWithoutUnit = false) {
    this.type = type;
    this.unit = unit;
    this.symbol = symbol;
    this.before = before;
    this.after = after;
    this.format = format;
    this.alternateUnit = alternateUnit;
    this.exactBefore = exactBefore;
    this.inchSuffixWithoutUnit = inchSuffixWithoutUnit;
  }

  matchesUnit(unit: string | null): boolean {
    return unit === this.unit || (this.alternateUnit !== null && unit === this.alternateUnit);
  }

  /** Older fractional-inch entries carry the quote in the value instead of the units attribute. */
  forStoredUnit(unit: string | null): DisplayValue {
    return this.inchSuffixWithoutUnit && unit === null
      ? new DisplayValue(this.type, null, this.symbol, this.before, this.after + "\"", this.format, this.alternateUnit,
        (this.exactBefore ?? "") + "\"", false)
      : this;
  }

  matches(text: string): boolean {
    if (this.exactBefore !== null) return text === this.exactBefore;
    return text.endsWith(this.symbol) && readNumber(text.slice(0, text.length - this.symbol.length), this.format) === this.before;
  }

  get currencyZero(): string {
    return formatFixed(0, 2, this.format) + this.symbol;
  }
}

/** `TfBlockDeserializer.UnitFormatOption`. */
export type UnitFormatOption = {
  spec: string;
  symbol: string;
  unit: string;
  accuracy: number;
  roundingMethod: number;
  suppressLeadingZeros: number;
  suppressSpaces: number;
  suppressTrailingZeros: number;
  useDefault: number;
  useGrouping: number;
  usePlusPrefix: number;
};

/** `TfBlockDeserializer.UnitOptions`. */
export type UnitOptions = {
  options: UnitFormatOption[];
  universalUnitSystem: number;
  decimalSymbol: number;
  digitGroupingSymbol: number;
  digitGroupingAmount: number;
};

type NamedRecord = { className: string; values: RecordValues };

/**
 * `WideDocument.UnitOptions`: the unit options of a UnitsElem block (the records of
 * ForgeTypeId, FormatOptions and AUnits objects in stored order). Null when the records do
 * not have exactly that shape.
 */
export function unitOptions(records: readonly NamedRecord[]): UnitOptions | null {
  const options: UnitFormatOption[] = [];
  const specs = new Set<string>();
  const ids: string[] = [];
  let units: RecordValues | null = null;
  for (const { className, values } of records) {
    switch (className) {
      case "ForgeTypeId": {
        const id = values.get("m_typeId");
        if (typeof id !== "string") return null;
        ids.push(id);
        break;
      }
      case "FormatOptions": {
        if (ids.length !== 3 || specs.has(ids[0]!)) return null;
        specs.add(ids[0]!);
        const accuracy = values.get("m_accuracy");
        if (typeof accuracy !== "number" || !Number.isFinite(accuracy) || accuracy < 0) return null;
        const flag = (field: string): number => {
          const value = values.get(field);
          return value === 0n || value === 1n ? Number(value) : 255;
        };
        const flags = ["m_bSuppressLeadingZeros", "m_bSuppressSpaces", "m_bSuppressTrailingZeros", "m_bUseDefault", "m_bUseGrouping",
          "m_bUsePlusPrefix"].map(flag);
        const rounding = values.get("m_roundingMethod");
        if (flags.some((f) => f === 255) || typeof rounding !== "bigint") return null;
        options.push({
          spec: ids[0]!, symbol: ids[1]!, unit: ids[2]!, accuracy, roundingMethod: Number(BigInt.asIntN(32, rounding)),
          suppressLeadingZeros: flags[0]!, suppressSpaces: flags[1]!, suppressTrailingZeros: flags[2]!, useDefault: flags[3]!,
          useGrouping: flags[4]!, usePlusPrefix: flags[5]!,
        });
        ids.length = 0;
        break;
      }
      case "AUnits":
        if (units !== null) return null;
        units = values;
        break;
    }
  }
  if (units === null || ids.length !== 0) return null;
  const unitValues = units;
  const integer = (field: string): number | null => {
    const value = unitValues.get(field);
    return typeof value === "bigint" ? Number(BigInt.asIntN(32, value)) : null;
  };
  const tail = ["m_universalUnitSystem", "m_decimalSymbol", "m_digitGroupingSymbol", "m_digitGroupingAmount"].map(integer);
  if (tail.some((value) => value === null)) return null;
  return {
    options, universalUnitSystem: tail[0]!, decimalSymbol: tail[1]!, digitGroupingSymbol: tail[2]!, digitGroupingAmount: tail[3]!,
  };
}

const POWERS_OF_TEN = [1, 0.1, 0.01, 0.001, 0.0001, 0.00001, 0.000001, 0.0000001, 0.00000001];

/**
 * `ParameterMeasurement.Display`: how Revit shows a value of the spec in a family's metadata,
 * given the document's units (a walk of its UnitsElem with the records of AUnits,
 * FormatOptions and ForgeTypeId), before and after the edit; null when that has not been
 * verified.
 */
export function display(specType: UnitType, walker: WideBlockWalker, units: Walk, before: number, after: number): DisplayValue | null {
  const records: NamedRecord[] = units.records.map((r) => ({ className: walker.class(r.classId)!.name, values: r.values }));
  const aUnitsRecords = records.filter((r) => r.className === "AUnits");
  if (aUnitsRecords.length !== 1) return null;
  const aUnits = aUnitsRecords[0]!;
  const decimalSymbol = aUnits.values.get("m_decimalSymbol");
  let format: NumberFormat | null = decimalSymbol === 0n ? INVARIANT : decimalSymbol === 1n ? DECIMAL_COMMA : null;
  if (format === null || !Number.isFinite(before) || !Number.isFinite(after)) return null;
  if (specType === UnitType.UT_Number) {
    const plain = plainNumber(after, format);
    return plain !== null ? new DisplayValue("Number", null, "", before, plain, format) : null;
  }
  let found: Unit | null;
  let accuracy: number;
  let symbol: string;
  let grouping: boolean;
  let suppressLeadingZeros: boolean;
  let suppressTrailingZeros: boolean;
  let suppressSpaces: boolean;
  let validDisplayFlags = true;
  const additional = singleOrDefault(ADDITIONAL_SPECS, (entry) => entry.unit === specType);
  const modern = unitOptions(records);
  if (modern !== null) {
    const specName = additional?.forge ?? (specType === UnitType.UT_Currency ? "autodesk.spec.measurable:currency"
      : SPEC_PREFIX + unitTypeName(specType).toLowerCase());
    const matching = modern.options.filter((o) => displayNameKey(o.spec) === specName);
    if (matching.length !== 1) return null;
    const option = matching[0]!;
    if (option.useDefault !== 0 || option.roundingMethod !== 0 || option.usePlusPrefix !== 0) return null;
    found = singleOrDefault(UNITS, (u) => u.spec === specType && UNIT_PREFIX + u.forge === displayNameKey(option.unit));
    accuracy = option.accuracy;
    symbol = displayNameKey(option.symbol);
    grouping = option.useGrouping !== 0;
    suppressLeadingZeros = option.suppressLeadingZeros !== 0;
    suppressTrailingZeros = option.suppressTrailingZeros !== 0;
    suppressSpaces = option.suppressSpaces !== 0;
  } else {
    if (records.some((r) => r.className === "ForgeTypeId")) return null;
    const pointers = units.captures.filter((c) => c.key === LEGACY_FORMATS + "@" + String(specType));
    if (pointers.length !== 1) return null;
    const pointer = pointers[0]!;
    if (pointer.kind !== CaptureKind.PointerClass || !(pointer.integer > 0n) || !(pointer.queuePosition >= 0)) return null;
    const tag = pointer.integer;
    const options = units.records.filter((r) => r.queueIndex === pointer.queuePosition && BigInt(r.classId) === tag
      && walker.class(r.classId)?.name === "FormatOptions");
    if (options.length !== 1) return null;
    const option = options[0]!.values;
    const precision = option.get("m_accuracy");
    const displayUnits = option.get("m_displayUnits");
    const legacySymbol = option.get("m_unitSymbol");
    const useGrouping = option.get("m_bUseGrouping");
    if (typeof precision !== "number" || typeof displayUnits !== "bigint" || typeof legacySymbol !== "bigint"
      || !(useGrouping === 0n || useGrouping === 1n)
      || ["m_bUseDefault", "m_roundingMethod", "m_bUsePlusPrefix"].some((f) => option.get(f) !== 0n)) return null;
    found = singleOrDefault(UNITS, (u) => u.spec === specType && u.legacy !== null && BigInt(u.legacy) === BigInt.asIntN(32, displayUnits));
    accuracy = precision;
    switch (legacySymbol) {
      case 0n: symbol = ""; break;
      case BigInt(UnitSymbolType.UST_DEGREE_SYMBOL): symbol = SYMBOL_PREFIX + "degree"; break;
      case BigInt(UnitSymbolType.UST_RAD): symbol = SYMBOL_PREFIX + "rad"; break;
      case BigInt(UnitSymbolType.UST_FOOT_SINGLE_QUOTE): symbol = SYMBOL_PREFIX + "footSingleQuote"; break;
      case BigInt(UnitSymbolType.UST_INCH_DOUBLE_QUOTE): symbol = SYMBOL_PREFIX + "inchDoubleQuote"; break;
      case BigInt(UnitSymbolType.UST_SF): symbol = SYMBOL_PREFIX + "sf"; break;
      case BigInt(UnitSymbolType.UST_CF): symbol = SYMBOL_PREFIX + "cf"; break;
      default: symbol = "unsupported";
    }
    grouping = option.get("m_bUseGrouping") === 1n;
    const leading = option.get("m_bSuppressLeadingZeros");
    const trailing = option.get("m_bSuppressTrailingZeros");
    const spaces = option.get("m_bSuppressSpaces");
    suppressLeadingZeros = leading !== 0n;
    suppressTrailingZeros = trailing !== 0n;
    suppressSpaces = spaces !== 0n;
    const flag = (value: unknown) => value === 0n || value === 1n;
    validDisplayFlags = flag(leading) && flag(trailing) && flag(spaces);
  }
  if (found === null) return null;
  const chosen = found;
  if (grouping) {
    format = groupedFormat(aUnits.values, format);
    if (format === null) return null;
  }
  if (chosen.forge === FEET_FRACTIONAL_INCHES || chosen.forge === FRACTIONAL_INCHES) {
    const inchesOnly = chosen.forge === FRACTIONAL_INCHES;
    if (!validDisplayFlags || suppressTrailingZeros
      || (symbol !== "" && !(inchesOnly && modern !== null && symbol === SYMBOL_PREFIX + "inchDoubleQuote"))
      || (inchesOnly && (suppressLeadingZeros || suppressSpaces))) return null;
    const inchSuffix = inchesOnly && symbol === "" ? "" : "\"";
    return displayFractionalLength(before, after, accuracy, inchesOnly, suppressLeadingZeros, suppressSpaces,
      modern === null ? null : chosen.atom, format, inchSuffix, grouping);
  }
  if (chosen.forge === DEGREES_MINUTES) {
    return validDisplayFlags && symbol === "" && !suppressLeadingZeros && !suppressTrailingZeros && !suppressSpaces
      ? displayDegreesMinutes(before, after, accuracy, format)
      : null;
  }
  const radians = chosen.input === "rad";
  if (radians && (!validDisplayFlags || suppressLeadingZeros || suppressSpaces)) return null;
  if ((suppressLeadingZeros || suppressTrailingZeros)
    && (specType === UnitType.UT_Currency || additional !== null || chosen.alternateAtom !== null)) return null;
  let suffix: string | null;
  if (symbol === "") suffix = "";
  else if (chosen.input === "deg" && symbol === SYMBOL_PREFIX + "degree") suffix = "°";
  else if (chosen.input === "rad" && symbol === SYMBOL_PREFIX + "rad") suffix = " rad";
  else if (chosen.input === "ft" && symbol === SYMBOL_PREFIX + "footSingleQuote") suffix = "'";
  else if (chosen.input === "in" && symbol === SYMBOL_PREFIX + "inchDoubleQuote") suffix = "\"";
  else if (chosen.input === "ft2" && symbol === SYMBOL_PREFIX + "sf") suffix = " SF";
  else if (chosen.input === "ft3" && symbol === SYMBOL_PREFIX + "cf") suffix = " CF";
  else suffix = null;
  if (suffix === null || (suppressSpaces && suffix.startsWith(" "))) return null;
  const shownSuffix = suffix;
  if (specType === UnitType.UT_Currency && accuracy !== 0.01) return null;
  let digits = 0;
  while (digits <= 8 && accuracy !== POWERS_OF_TEN[digits]) digits += 1;
  if (digits > 8) return null;
  const round = (number: number): number => {
    const displayValue = number / chosen.toInternal;
    if (!radians) return roundAwayFromZero(displayValue, digits);
    const steps = roundedTicks(Math.abs(displayValue), accuracy, 1n, 1n << 52n);
    return steps !== null ? copySign(Number(steps) * accuracy, displayValue) : Number.NaN;
  };
  const oldValue = round(before);
  const newValue = round(after);
  if (!Number.isFinite(oldValue) || !Number.isFinite(newValue)) return null;
  const custom = radians && suppressTrailingZeros
    ? (grouping ? "#,0" : "0") + (digits === 0 ? "" : "." + "#".repeat(digits))
    : null;
  const normalizeZero = radians || grouping || format === DECIMAL_COMMA || specType === UnitType.UT_Currency
    || chosen.alternateAtom !== null;
  const rendered = format;
  const render = (value: number): string => {
    const shown = normalizeZero && value === 0 ? 0 : value;
    return (custom !== null ? formatCustom(shown, custom, rendered) : formatFixed(shown, digits, rendered, grouping)) + shownSuffix;
  };
  return new DisplayValue(additional?.atom ?? unitTypeName(specType), chosen.atom, shownSuffix, oldValue, render(newValue), rendered,
    symbol === "" ? chosen.alternateAtom : null, radians || grouping ? render(oldValue) : null);
}

function displayFractionalLength(before: number, after: number, accuracy: number, inchesOnly: boolean,
  suppressLeadingZeros: boolean, suppressSpaces: boolean, atomUnit: string | null, format: NumberFormat, inchSuffix: string,
  grouping: boolean): DisplayValue | null {
  const INCHES_PER_FOOT = 12n;
  const TICKS_PER_INCH = 1n << 20n;
  const TICKS_PER_FOOT = INCHES_PER_FOOT * TICKS_PER_INCH;
  const ticksPerUnit = inchesOnly ? TICKS_PER_INCH : TICKS_PER_FOOT;
  const maxTicks = 0x7fffffffn * ticksPerUnit;
  // Revit stores fractional accuracy in display units on a grid of 1/2^20 inch.
  const ticksPerStep = accuracyTicks(accuracy, ticksPerUnit, maxTicks);
  if (ticksPerStep === null) return null;
  const wholeFeet = !inchesOnly && ticksPerStep % TICKS_PER_FOOT === 0n;
  const integer = (value: bigint) => formatInteger(value, format, grouping);

  const render = (feetValue: number): string | null => {
    const displayValue = Math.abs(feetValue) * (inchesOnly ? 12 : 1);
    if (displayValue > 0x7fffffff) return null;
    const ticks = roundedTicks(displayValue, accuracy, ticksPerStep, maxTicks);
    if (ticks === null) return null;
    const wholeInches = ticks / TICKS_PER_INCH;
    const feet = inchesOnly ? 0n : wholeInches / INCHES_PER_FOOT;
    const inches = inchesOnly ? wholeInches : wholeInches % INCHES_PER_FOOT;
    let text = feetValue < 0 && ticks !== 0n ? "-" : "";
    if (wholeFeet) return text + integer(feet) + "'";
    const showFeet = !inchesOnly && (feet !== 0n || !suppressLeadingZeros);
    let numerator = ticks % TICKS_PER_INCH;
    if (showFeet) text += integer(feet) + (suppressSpaces ? "'-" : "' - ");
    if (showFeet || inches !== 0n || numerator === 0n) text += integer(inches);
    if (numerator !== 0n) {
      let reducedDenominator = TICKS_PER_INCH;
      while ((numerator & 1n) === 0n) {
        numerator /= 2n;
        reducedDenominator /= 2n;
      }
      if (showFeet || inches !== 0n) text += " ";
      text += `${numerator}/${reducedDenominator}`;
    }
    return text + inchSuffix;
  };

  const oldText = render(before);
  const newText = render(after);
  return oldText !== null && newText !== null
    ? new DisplayValue("Length", atomUnit, "", 0, newText, format, null, oldText, inchesOnly && inchSuffix === "")
    : null;
}

function displayDegreesMinutes(before: number, after: number, accuracy: number, format: NumberFormat): DisplayValue | null {
  const TICKS_PER_SECOND = 100_000_000n;
  const TICKS_PER_MINUTE = 60n * TICKS_PER_SECOND;
  const TICKS_PER_DEGREE = 60n * TICKS_PER_MINUTE;
  const MAX_TICKS = 0x7fffffffffffffffn / 2n;
  // Revit stores the step in degrees on a grid of 10^-8 arcsecond.
  const ticksPerStep = accuracyTicks(accuracy, TICKS_PER_DEGREE, MAX_TICKS);
  if (ticksPerStep === null) return null;
  let digits = 8;
  for (let decimalTicks = ticksPerStep; digits > 0 && decimalTicks % 10n === 0n; decimalTicks /= 10n) digits -= 1;
  const secondsPattern = digits === 0 ? "00" : "00." + "0".repeat(digits);

  const render = (radians: number): string | null => {
    const degreesValue = Math.abs(radians) / RADIANS_PER_DEGREE;
    const ticks = roundedTicks(degreesValue, accuracy, ticksPerStep, MAX_TICKS);
    if (ticks === null) return null;
    const sign = radians < 0 && ticks !== 0n ? "-" : "";
    const degrees = ticks / TICKS_PER_DEGREE;
    const minutes = (ticks % TICKS_PER_DEGREE) / TICKS_PER_MINUTE;
    const seconds = Number(ticks % TICKS_PER_MINUTE) / Number(TICKS_PER_SECOND);
    return `${sign}${degrees}° ${formatIntegerPadded(minutes, 2)}' ` + formatCustom(seconds, secondsPattern, format) + "\"";
  };

  const oldText = render(before);
  const newText = render(after);
  return oldText !== null && newText !== null ? new DisplayValue("Angle", null, "", 0, newText, format, null, oldText) : null;
}

function accuracyTicks(accuracy: number, ticksPerUnit: bigint, maxTicks: bigint): bigint | null {
  const encodedTicks = accuracy * Number(ticksPerUnit);
  const integralTicks = roundToEven(encodedTicks);
  return integralTicks >= 1 && integralTicks <= Number(maxTicks)
    && (integralTicks === encodedTicks || integralTicks / Number(ticksPerUnit) === accuracy)
    ? BigInt(integralTicks)
    : null;
}

function roundedTicks(displayValue: number, accuracy: number, ticksPerStep: bigint, maxTicks: bigint): bigint | null {
  const steps = displayValue / accuracy;
  if (!(steps < 2 ** 52)) return steps >= 2 ** 52 ? null : roundedNaN(steps, ticksPerStep, maxTicks);
  // The same midpoint tolerance as the Revit fractional display reader.
  const roundedSteps = BigInt(Math.floor(steps + 0.5 + 1e-9));
  return roundedSteps <= maxTicks / ticksPerStep ? roundedSteps * ticksPerStep : null;
}

/** `(long)Math.Floor(NaN)` is 0 on .NET 8 and later (saturating conversion). */
function roundedNaN(_steps: number, ticksPerStep: bigint, maxTicks: bigint): bigint | null {
  return 0n <= maxTicks / ticksPerStep ? 0n : null;
}

function groupedFormat(units: RecordValues, format: NumberFormat): NumberFormat | null {
  const groupingSymbol = units.get("m_digitGroupingSymbol");
  const separator = groupingSymbol === 0n ? "." : groupingSymbol === 1n ? "," : groupingSymbol === 2n ? " " : groupingSymbol === 3n ? "'" : null;
  const amount = units.get("m_digitGroupingAmount");
  const sizes = amount === 0n ? [3, 2] : amount === 1n ? [3] : null;
  if (separator === null || sizes === null) return null;
  return { decimalSeparator: format.decimalSeparator, groupSeparator: separator, groupSizes: sizes };
}
