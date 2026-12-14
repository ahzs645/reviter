/**
 * The unit, number and formula code ported from RvtIO for parameter writes:
 * .NET invariant number formatting and parsing (against vectors a .NET 10
 * console produced), ParameterMeasurement (ported from RvtIO's
 * ParameterMeasurementTests), ParameterFormulaEvaluator (ported from
 * ParameterFormulaEvaluatorTests) and the relocation check of linked images
 * and TransmissionData references.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { RvtWriteRefused } from "../lib/reviter/rvt-write/source.ts";
import { UnitType } from "../lib/reviter/rvt-write/rvtio/built-ins.ts";
import * as N from "../lib/reviter/rvt-write/rvtio/dotnet-number.ts";
import * as Relocation from "../lib/reviter/rvt-write/rvtio/external-reference-relocation.ts";
import * as ImportedImageReference from "../lib/reviter/rvt-write/rvtio/imported-image-reference.ts";
import * as Evaluator from "../lib/reviter/rvt-write/rvtio/parameter-formula-evaluator.ts";
import * as M from "../lib/reviter/rvt-write/rvtio/parameter-measurement.ts";
import { SchemaDocument } from "../lib/reviter/rvt-write/rvtio/tf-schema.ts";
import {
  ALL_ITEMS_KEY_PREFIX, type Capture, CaptureKind, Walk, WideBlockWalker,
} from "../lib/reviter/rvt-write/rvtio/wide-block-walker.ts";

function capture(key: string, kind: CaptureKind, integer: bigint, real: number, text: string | null, atRoot: boolean,
  queueIndex: number, declaringClass: string, field: string, queuePosition = -1): Capture {
  return {
    key, kind, integer, real, text, atRoot, queueIndex, declaringClass, field, valueOffset: 0, queuePosition,
    targetQueueIndex: null, isElementId: false,
  };
}

function walkerOf(names: string[]): WideBlockWalker {
  const schema = new SchemaDocument();
  schema.classes = names.map((name, index) => ({ id: index + 1, name, base: 0, version: 1, fields: [], guids: [] }));
  return new WideBlockWalker(schema, () => null, []);
}

function refusal(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof RvtWriteRefused) return error.code;
    throw error;
  }
  assert.fail("expected a refusal");
}

// ---------------------------------------------------------------------------------------------
// .NET numbers

test(".NET invariant formatting, rounding and parsing agree with .NET 10", () => {
  const data = JSON.parse(readFileSync(new URL("./fixtures/rvtio-dotnet-number-vectors.json", import.meta.url), "utf8"));
  const comma: N.NumberFormat = { decimalSeparator: ",", groupSeparator: ",", groupSizes: [3] };
  const indian: N.NumberFormat = { decimalSeparator: ".", groupSeparator: "'", groupSizes: [3, 2] };
  const bits = (x: number) => String(N.doubleToBits(x));
  let checked = 0;
  const eq = (got: string, expected: string, what: string) => {
    checked += 1;
    assert.equal(got, expected, what);
  };
  for (const row of data.rows) {
    const v = N.bitsToDouble(BigInt(row.bits));
    const at = `${row.bits} (${v})`;
    eq(N.formatFixed(v, 0, N.INVARIANT), row.F0, "F0 " + at);
    eq(N.formatFixed(v, 2, N.INVARIANT), row.F2, "F2 " + at);
    eq(N.formatFixed(v, 3, N.INVARIANT), row.F3, "F3 " + at);
    eq(N.formatFixed(v, 8, N.INVARIANT), row.F8, "F8 " + at);
    eq(N.formatFixed(v, 2, N.INVARIANT, true), row.N2, "N2 " + at);
    eq(N.formatFixed(v, 2, comma, true), row.Nc2, "Nc2 " + at);
    eq(N.formatFixed(v, 2, indian, true), row.Ni2, "Ni2 " + at);
    eq(N.formatCustom(v, "0.##", N.INVARIANT), row["c:0.##"], "0.## " + at);
    eq(N.formatCustom(v, "#,0.##", indian), row["ci:#,0.##"], "#,0.## " + at);
    eq(N.formatCustom(v, "#,0.########", N.INVARIANT), row["c:#,0.########"], "#,0.######## " + at);
    eq(N.formatCustom(v, "00.000", N.INVARIANT), row["c:00.000"], "00.000 " + at);
    eq(N.formatRoundTrip(v, N.INVARIANT), row.R, "R " + at);
    eq(N.formatRoundTrip(v, comma), row.Rc, "R comma " + at);
    eq(bits(N.roundAwayFromZero(v, 0)), row.A0, "Round(0) " + at);
    eq(bits(N.roundAwayFromZero(v, 2)), row.A2, "Round(2) " + at);
    eq(bits(N.roundAwayFromZero(v, 3)), row.A3, "Round(3) " + at);
    eq(bits(N.roundToEven(v)), row.E, "Round " + at);
    eq(bits(N.bitIncrement(v)), row.inc, "BitIncrement " + at);
    eq(bits(N.bitDecrement(v)), row.dec, "BitDecrement " + at);
    eq(String(N.iLogB(v)), row.ilogb, "ILogB " + at);
    eq(bits(N.scaleB(v, -1080)), row["scaleb-1080"], "ScaleB " + at);
  }
  for (const p of data.parses) {
    const a = N.tryParseDouble(p.s, N.INVARIANT);
    const b = N.tryParseDouble(p.s, comma);
    eq(a === null ? "null" : bits(a), p.ok ? p.v : "null", "parse " + JSON.stringify(p.s));
    eq(b === null ? "null" : bits(b), p.okc ? p.vc : "null", "parse comma " + JSON.stringify(p.s));
    eq(N.dotnetTrim(p.s), p.trim, "trim " + JSON.stringify(p.s));
  }
  assert.ok(checked > 3000);
});

test(".NET rounding edge cases", () => {
  assert.equal(N.formatFixed(0.125, 2, N.INVARIANT), "0.12"); // correctly rounded, ties to even
  assert.equal(N.formatFixed(2.5, 0, N.INVARIANT), "2");
  assert.equal(N.formatCustom(0.125, "0.##", N.INVARIANT), "0.13"); // 15 digits, then half up
  assert.equal(N.formatCustom(1.005, "0.##", N.INVARIANT), "1.01");
  assert.equal(N.formatFixed(-0.001, 2, N.INVARIANT), "-0.00");
  assert.equal(N.formatRoundTrip(1e-5, N.INVARIANT), "1E-05");
  assert.equal(N.formatRoundTrip(1.5e21, N.INVARIANT), "1.5E+21");
  assert.equal(N.formatRoundTrip(0.0001, N.INVARIANT), "0.0001");
  assert.equal(N.formatFixed(12345678.625, 2, { decimalSeparator: ".", groupSeparator: "'", groupSizes: [3, 2] }, true), "1'23'45'678.62"); // an exact tie: ties to even
  assert.equal(N.roundAwayFromZero(2.5, 0), 3);
  assert.equal(N.roundAwayFromZero(-2.5, 0), -3);
  assert.equal(N.roundToEven(2.5), 2);
  assert.equal(N.tryParseDouble("∞"), null);
  assert.equal(N.tryParseDouble(" -infinity "), -Infinity);
  assert.equal(N.tryParseDouble("12,5"), null);
  assert.equal(N.tryParseLongNone("12"), 12n);
  assert.equal(N.tryParseLongNone("-12"), null);
  assert.equal(N.tryParseLongNone(" 12"), null);
});

// ---------------------------------------------------------------------------------------------
// ParameterMeasurement (RvtIO ParameterMeasurementTests)

const UNITS_CLASS = 1;
const FORMAT_CLASS = 2;
const TYPE_ID_CLASS = 3;
const measurementWalker = walkerOf(["AUnits", "FormatOptions", "ForgeTypeId"]);
const DUT = M.DisplayUnitType;
const UST = M.UnitSymbolType;

function displayUnits(spec: UnitType, unitId: string, legacyUnit: number, symbol: string, legacySymbol: number, legacy: boolean): Walk {
  const layout = new Walk();
  const format = new Map<string, unknown>([
    ["m_accuracy", 0.01], ["m_roundingMethod", 0n], ["m_bUseDefault", 0n], ["m_bUseGrouping", 0n],
    ["m_bUsePlusPrefix", 0n], ["m_bSuppressLeadingZeros", 0n], ["m_bSuppressTrailingZeros", 0n], ["m_bSuppressSpaces", 0n],
  ]);
  if (legacy) {
    format.set("m_displayUnits", BigInt(legacyUnit));
    format.set("m_unitSymbol", BigInt(legacySymbol));
    layout.captures.push(capture(M.LEGACY_FORMATS + "@" + spec, CaptureKind.PointerClass, BigInt(FORMAT_CLASS), 0, null, true, 0,
      "AUnits", "m_formatOptionsMap", 1));
  } else {
    const name = M.unitTypeName(spec).toLowerCase();
    for (const id of [`autodesk.spec.aec:${name}-1.0.0`, symbol === "" ? "" : `autodesk.unit.symbol:${symbol}-1.0.1`,
      `autodesk.unit.unit:${unitId}-1.0.1`]) {
      layout.records.push({ classId: TYPE_ID_CLASS, queueIndex: 0, values: new Map([["m_typeId", id]]) });
    }
  }
  layout.records.push({ classId: FORMAT_CLASS, queueIndex: 1, values: format });
  layout.records.push({
    classId: UNITS_CLASS, queueIndex: 0, values: new Map<string, unknown>([
      ["m_universalUnitSystem", 1n], ["m_decimalSymbol", 0n], ["m_digitGroupingSymbol", 1n], ["m_digitGroupingAmount", 0n],
    ]),
  });
  return layout;
}

const valuesOf = (layout: Walk, classId: number) => {
  const found = layout.records.filter((record) => record.classId === classId);
  assert.equal(found.length, 1);
  return found[0]!.values;
};

function setGrouping(layout: Walk, decimalSymbol: number, groupSymbol: number, groupSize: number): void {
  const units = valuesOf(layout, UNITS_CLASS);
  units.set("m_decimalSymbol", BigInt(decimalSymbol));
  units.set("m_digitGroupingSymbol", BigInt(groupSymbol));
  units.set("m_digitGroupingAmount", BigInt(groupSize));
  valuesOf(layout, FORMAT_CLASS).set("m_bUseGrouping", 1n);
}

function fractionalLayout(inches: boolean, symbol: boolean, legacy: boolean, accuracy: number): Walk {
  const layout = displayUnits(UnitType.UT_Length, inches ? "fractionalInches" : "feetFractionalInches",
    inches ? DUT.DUT_FRACTIONAL_INCHES : DUT.DUT_FEET_FRACTIONAL_INCHES, symbol ? "inchDoubleQuote" : "", UST.UST_NONE, legacy);
  valuesOf(layout, FORMAT_CLASS).set("m_accuracy", accuracy);
  return layout;
}

const display = (spec: UnitType, layout: Walk, before: number, after: number) => M.display(spec, measurementWalker, layout, before, after);

test("a unit gives how many internal units it is", () => {
  assert.equal(M.internalPerUnit("autodesk.unit.unit:general-1.0.1"), 1.0);
  assert.equal(M.internalPerUnit("autodesk.unit.unit:millimeters-1.0.1"), 0.001 / 0.3048);
  assert.equal(M.internalPerUnit("autodesk.unit.unit:gradians-1.0.1"), null);
});

test("formats decimal imperial family metadata", () => {
  const rows: [UnitType, string, number, string, number, string, string, string][] = [
    [UnitType.UT_Length, "feet", DUT.DUT_DECIMAL_FEET, "footSingleQuote", UST.UST_FOOT_SINGLE_QUOTE, "'", "ft", "'"],
    [UnitType.UT_Length, "inches", DUT.DUT_DECIMAL_INCHES, "inchDoubleQuote", UST.UST_INCH_DOUBLE_QUOTE, "\"", "in", "\""],
    [UnitType.UT_Area, "squareFeet", DUT.DUT_SQUARE_FEET, "sf", UST.UST_SF, "SF", "ft²", " SF"],
    [UnitType.UT_Volume, "cubicFeet", DUT.DUT_CUBIC_FEET, "cf", UST.UST_CF, "CF", "ft³", " CF"],
  ];
  for (const [spec, unitId, legacyUnit, symbolId, legacySymbol, label, alternate, suffix] of rows) {
    const inches = legacyUnit === DUT.DUT_DECIMAL_INCHES;
    for (const legacy of [false, true]) {
      for (const showSymbol of [false, true]) {
        const expectedSuffix = showSymbol ? suffix : "";
        const units = displayUnits(spec, unitId, legacyUnit, showSymbol ? symbolId : "", showSymbol ? legacySymbol : UST.UST_NONE, legacy);
        const value = display(spec, units, inches ? 0.09375000000000001 : 1.125, inches ? -1.0416666666666668e-05 : -0.000125);
        assert.ok(value, `${unitId} ${legacy} ${showSymbol}`);
        assert.equal(value.unit, label);
        assert.ok(value.matchesUnit(label));
        assert.equal(value.matchesUnit(alternate), !showSymbol);
        assert.equal(value.matchesUnit(null), false);
        assert.equal(value.matchesUnit("m"), false);
        assert.ok(value.matches("1.13" + expectedSuffix));
        assert.equal(value.after, "0.00" + expectedSuffix);
      }
    }
  }
});

test("formats fractional lengths in family metadata", () => {
  const rows: [boolean, boolean, boolean, number, number, string, number, string][] = [
    [false, false, false, 1.0 / 96, -0.005208333333333333, "-0' - 0 1/8\"", 0.9973958333333334, "1' - 0\""],
    [false, false, true, 1.0 / 192, 0.046875, "9/16\"", -0.000125, "0\""],
    [true, false, false, 0.125, -0.005208333333333334, "-1/8", 0.9947916666666667, "12"],
    [true, true, false, 0.125, -0.005208333333333334, "-1/8\"", 0.9947916666666667, "12\""],
    [false, false, false, 0.03125, 0.015625, "0' - 0 3/8\"", 0.984375, "1' - 0\""],
    [true, false, false, 1.5, -0.0625, "-1 1/2", 0.9375, "12"],
    [true, false, false, 6, -0.25, "-6", 1.25, "18"],
    [false, false, false, 1, -0.5, "-1'", 1.5, "2'"],
    [false, false, true, 1, -0.01, "0'", 1.5, "2'"],
  ];
  for (const [inches, symbol, compactFeet, accuracy, before, oldText, after, newText] of rows) {
    for (const legacy of symbol ? [false] : [false, true]) {
      const layout = fractionalLayout(inches, symbol, legacy, accuracy);
      const options = valuesOf(layout, FORMAT_CLASS);
      options.set("m_bSuppressLeadingZeros", compactFeet ? 1n : 0n);
      options.set("m_bSuppressSpaces", compactFeet ? 1n : 0n);
      const value = display(UnitType.UT_Length, layout, before, after);
      assert.ok(value, oldText);
      const units: (string | null)[] = inches && !legacy && !symbol ? ["\"", null] : [inches && !legacy ? "\"" : null];
      for (const unit of units) {
        const suffix = inches && unit === null ? "\"" : "";
        const stored = value.forStoredUnit(unit);
        assert.ok(stored.matchesUnit(unit));
        assert.equal(stored.matchesUnit("in"), false);
        assert.ok(stored.matches(oldText + suffix), `${oldText} ${legacy}`);
        assert.equal(stored.matches(oldText + suffix + " "), false);
        assert.equal(stored.after, newText + suffix);
      }
    }
  }
});

test("formats degrees, minutes and seconds", () => {
  const rows: [number, number, string, string, string, string][] = [
    [1, 0, "22.1250345", "22° 07' 30\"", "-13.3754", "-13° 22' 31\""],
    [0.01, 1, "22.1250345", "22° 07' 30,12\"", "-0.000125", "-0° 00' 00,45\""],
    [1, 0, "-0.000125", "0° 00' 00\"", "12.99986111111111", "13° 00' 00\""],
    [60, 0, "22.1250345", "22° 08' 00\"", "-13.3754", "-13° 23' 00\""],
    [3600, 0, "-13.3754", "-13° 00' 00\"", "12.5", "13° 00' 00\""],
  ];
  for (const [stepSeconds, decimalSymbol, before, oldText, after, newText] of rows) {
    for (const legacy of [false, true]) {
      const options = displayUnits(UnitType.UT_Angle, "degreesMinutes", DUT.DUT_DEGREES_AND_MINUTES, "", UST.UST_NONE, legacy);
      valuesOf(options, FORMAT_CLASS).set("m_accuracy", stepSeconds / 3600);
      valuesOf(options, UNITS_CLASS).set("m_decimalSymbol", BigInt(decimalSymbol));
      const value = display(UnitType.UT_Angle, options, M.parse(UnitType.UT_Angle, before + " deg")!,
        M.parse(UnitType.UT_Angle, after + " deg")!);
      assert.ok(value, oldText);
      assert.equal(value.type, "Angle");
      assert.ok(value.matchesUnit(null));
      assert.equal(value.matchesUnit("°"), false);
      assert.ok(value.matches(oldText), oldText);
      assert.equal(value.matches(oldText + " "), false);
      assert.equal(value.after, newText);
    }
  }
});

test("refuses unverified degrees-minutes options", () => {
  for (const [accuracy, field, value] of [[1e-13, "m_bUseGrouping", 0n], [1.0 / 3600, "m_bUseGrouping", 2n],
    [1.0 / 3600, "m_bSuppressSpaces", 1n]] as const) {
    const layout = displayUnits(UnitType.UT_Angle, "degreesMinutes", DUT.DUT_DEGREES_AND_MINUTES, "", UST.UST_NONE, true);
    const options = valuesOf(layout, FORMAT_CLASS);
    options.set("m_accuracy", accuracy);
    options.set(field, value);
    assert.equal(display(UnitType.UT_Angle, layout, 1, 2), null);
  }
});

test("degrees, minutes and seconds keep an ungrouped degree count", () => {
  const layout = displayUnits(UnitType.UT_Angle, "degreesMinutes", DUT.DUT_DEGREES_AND_MINUTES, "", UST.UST_NONE, false);
  valuesOf(layout, FORMAT_CLASS).set("m_accuracy", 1.0 / 3600);
  setGrouping(layout, 1, 2, 1);
  const value = display(UnitType.UT_Angle, layout, M.parse(UnitType.UT_Angle, "12345.625 deg")!,
    M.parse(UnitType.UT_Angle, "999.9998611111112 deg")!);
  assert.ok(value);
  assert.ok(value.matches("12345° 37' 30\""));
  assert.equal(value.matches("12 345° 37' 30\""), false);
  assert.equal(value.after, "1000° 00' 00\"");
});

test("formats radians in legacy and modern family metadata", () => {
  for (const [showSymbol, trim, previous, rounded, zero] of [[false, false, "1.13", "10.00", "0.00"],
    [true, false, "1.13 rad", "10.00 rad", "0.00 rad"], [true, true, "1.13 rad", "10 rad", "0 rad"]] as const) {
    for (const legacy of [false, true]) {
      const layout = displayUnits(UnitType.UT_Angle, "radians", DUT.DUT_RADIANS, showSymbol ? "rad" : "",
        showSymbol ? UST.UST_RAD : UST.UST_NONE, legacy);
      valuesOf(layout, FORMAT_CLASS).set("m_bSuppressTrailingZeros", trim ? 1n : 0n);
      const value = display(UnitType.UT_Angle, layout, 1.125, 9.995);
      assert.ok(value);
      assert.ok(value.matchesUnit("rad"));
      assert.ok(value.matches(previous));
      assert.equal(value.after, rounded);
      assert.equal(display(UnitType.UT_Angle, layout, 1.125, -0.00125)?.after, zero);
    }
  }
});

test("refuses unverified fractional options", () => {
  for (const [accuracy, field, value] of [[0, "m_bUseGrouping", 0n], [0.3, "m_bUseGrouping", 0n], [0.125, "m_bUseGrouping", 2n],
    [0.125, "m_bSuppressTrailingZeros", 1n], [0.125, "m_bSuppressSpaces", 2n]] as const) {
    const layout = fractionalLayout(true, false, true, accuracy);
    valuesOf(layout, FORMAT_CLASS).set(field, value);
    assert.equal(display(UnitType.UT_Length, layout, 1, 2), null, `${accuracy} ${field}`);
  }
});

test("converts units to the internal value Revit stores", () => {
  assert.equal(M.parse(UnitType.UT_Length, "1.125 in"), 0.09375000000000001);
  assert.equal(M.parse(UnitType.UT_Length, "8.5 in"), 0.7083333333333334);
  assert.equal(M.parse(UnitType.UT_Length, "-2.375 in"), -0.19791666666666669);
  assert.equal(M.parse(UnitType.UT_Angle, "22.125 deg"), 0.38615409700374503);
  assert.equal(M.parse(UnitType.UT_Angle, "-13.375 deg"), -0.23343778745424135);
  const rows: [UnitType, string, number][] = [
    [UnitType.UT_Length, "1 mm", 0.0032808398950131233], [UnitType.UT_Length, "2.5 cm", 0.08202099737532809],
    [UnitType.UT_Length, "1 m", 3.2808398950131235], [UnitType.UT_Length, "-3 m", -9.84251968503937],
    [UnitType.UT_Length, "1 ft", 1], [UnitType.UT_Length, "  2.5\tmm ", 0.008202099737532808],
    [UnitType.UT_Area, "1 m2", 10.763910416709722], [UnitType.UT_Area, "4 m²", 43.05564166683889],
    [UnitType.UT_Area, "3 ft2", 3], [UnitType.UT_Area, "3 ft²", 3],
    [UnitType.UT_Volume, "1 m3", 35.31466672148859], [UnitType.UT_Volume, "0.5 m³", 17.657333360744296],
    [UnitType.UT_Volume, "2 ft3", 2], [UnitType.UT_Volume, "2 ft³", 2],
    [UnitType.UT_Angle, "0.5 rad", 0.5], [UnitType.UT_Angle, "-2 rad", -2],
    [UnitType.UT_Angle, "90 deg", 1.5707963267948966], [UnitType.UT_Angle, "90 °", 1.5707963267948966],
    [UnitType.UT_Currency, "12.5", 12.5], [UnitType.UT_Currency, "-0.25", -0.25],
    [UnitType.UT_Number, "1e3", 1000], [UnitType.UT_Number, " 7 ", 7],
  ];
  for (const [spec, input, expected] of rows) {
    const parsed = M.parse(spec, input);
    assert.ok(parsed !== null, input);
    assert.ok(Math.abs(parsed - expected) <= Math.abs(expected) * 1e-12, `${input}: ${parsed}`);
  }
});

test("refuses a value without a known unit or outside the double range", () => {
  const rows: [UnitType, string][] = [
    [UnitType.UT_Length, ""], [UnitType.UT_Length, "5"], [UnitType.UT_Length, "5 furlongs"], [UnitType.UT_Length, "5 m2"],
    [UnitType.UT_Length, "abc m"], [UnitType.UT_Length, "NaN m"], [UnitType.UT_Length, "1e400 m"], [UnitType.UT_Length, "1e308 m"],
    [UnitType.UT_Area, "5 m"], [UnitType.UT_Volume, "5 ft2"], [UnitType.UT_Angle, "5 mm"], [UnitType.UT_Currency, "12.5 $"],
    [UnitType.UT_Currency, "1e400"], [UnitType.UT_Number, "12,5"], [UnitType.UT_Number, "NaN"],
  ];
  for (const [spec, input] of rows) assert.equal(M.parse(spec, input), null, JSON.stringify(input));
});

test("numbers whose metadata text needs an exponent are refused; others are their shortest round-trip text", () => {
  const general = () => displayUnits(UnitType.UT_Number, "", DUT.DUT_GENERAL, "", UST.UST_NONE, false);
  for (const value of [1e-05, -2.5e-07, 1.5e21, 1e30]) {
    assert.equal(M.plainNumber(value, N.INVARIANT), null);
    assert.equal(display(UnitType.UT_Number, general(), 1, value), null);
  }
  for (const [value, expected] of [[0.0001, "0.0001"], [123456789012345, "123456789012345"], [-12.5, "-12.5"]] as const) {
    assert.equal(M.plainNumber(value, N.INVARIANT), expected);
    assert.equal(display(UnitType.UT_Number, general(), 1, value)?.after, expected);
  }
});

test("groups whole units in fractional lengths", () => {
  const rows: [boolean, number, number, number, number, number, string, string][] = [
    [false, 0, 1, 1, 12345.625, 999.9973958333334, "12,345' - 7 1/2\"", "1,000' - 0\""],
    [false, 0, 0, 1, 12345.625, 999.9973958333334, "12.345' - 7 1/2\"", "1.000' - 0\""],
    [false, 1, 3, 0, 12345678.625, 999.9973958333334, "1'23'45'678' - 7 1/2\"", "1'000' - 0\""],
    [true, 1, 2, 1, 1028.8020833333333, 83.328125, "12 345 5/8", "1 000"],
    [true, 1, 1, 1, 1028.8020833333333, 83.328125, "12,345 5/8", "1,000"],
  ];
  for (const [inches, decimalSymbol, groupSymbol, groupSize, before, after, oldText, newText] of rows) {
    for (const legacy of [false, true]) {
      const layout = fractionalLayout(inches, false, legacy, inches ? 0.125 : 1.0 / 96);
      setGrouping(layout, decimalSymbol, groupSymbol, groupSize);
      const value = display(UnitType.UT_Length, layout, before, after);
      assert.ok(value, oldText);
      const unit = inches && !legacy ? "\"" : null;
      const suffix = inches && legacy ? "\"" : "";
      const stored = value.forStoredUnit(unit);
      assert.ok(stored.matchesUnit(unit));
      assert.ok(stored.matches(oldText + suffix), oldText);
      assert.equal(stored.matches(oldText + suffix + " "), false);
      assert.equal(stored.after, newText + suffix);
    }
  }
});

test("formats grouped family metadata", () => {
  for (const [decimalSymbol, groupSymbol, groupSize, expected, zero] of [[1, 0, 1, "12.345.678,63", "0,00"],
    [1, 2, 1, "12 345 678,63", "0,00"], [1, 3, 0, "1'23'45'678,63", "0,00"], [0, 1, 1, "12,345,678.63", "0.00"],
    [0, 0, 1, "12.345.678.63", "0.00"], [1, 1, 1, "12,345,678,63", "0,00"]] as const) {
    for (const legacy of [false, true]) {
      const layout = displayUnits(UnitType.UT_Length, "feet", DUT.DUT_DECIMAL_FEET, "", UST.UST_NONE, legacy);
      setGrouping(layout, decimalSymbol, groupSymbol, groupSize);
      const value = display(UnitType.UT_Length, layout, 12345678.625, -0.000125);
      assert.ok(value, expected);
      assert.ok(value.matches(expected), expected);
      assert.equal(value.matches("12345678.63"), false);
      assert.equal(value.after, zero);
    }
  }
});

test("formats localized unitless numbers without grouping or rounding", () => {
  const layout = displayUnits(UnitType.UT_Number, "", DUT.DUT_GENERAL, "", UST.UST_NONE, false);
  setGrouping(layout, 1, 2, 1);
  const value = display(UnitType.UT_Number, layout, 12345.625, -0.000125);
  assert.ok(value);
  assert.ok(value.matchesUnit(null));
  assert.ok(value.matches("12345,625"));
  assert.equal(value.matches("12 345,625"), false);
  assert.equal(value.after, "-0,000125");
  assert.equal(M.parse(UnitType.UT_Number, "12345,625"), null);
});

test("refuses unverified decimal, grouping and imperial part-atom options", () => {
  for (const [decimalSymbol, groupSymbol, groupSize] of [[2, 0, 1], [1, 4, 1], [1, 0, 2]]) {
    const layout = displayUnits(UnitType.UT_Length, "feet", DUT.DUT_DECIMAL_FEET, "", UST.UST_NONE, false);
    setGrouping(layout, decimalSymbol!, groupSymbol!, groupSize!);
    assert.equal(display(UnitType.UT_Length, layout, 12345.625, 2), null);
  }
  for (const [symbol, suppressZeros, suppressSpaces] of [["footSingleQuote", false, false], ["cf", true, false], ["cf", false, true]] as const) {
    const units = displayUnits(UnitType.UT_Volume, "cubicFeet", DUT.DUT_CUBIC_FEET, symbol, UST.UST_NONE, false);
    const format = valuesOf(units, FORMAT_CLASS);
    format.set("m_bSuppressTrailingZeros", suppressZeros ? 1n : 0n);
    format.set("m_bSuppressSpaces", suppressSpaces ? 1n : 0n);
    assert.equal(display(UnitType.UT_Volume, units, 1, 2), null);
  }
});

// ---------------------------------------------------------------------------------------------
// ParameterFormulaEvaluator (RvtIO ParameterFormulaEvaluatorTests)

const NumberSpec = "autodesk.spec.aec:number-2.0.0";
const LengthSpec = "autodesk.spec.aec:length-2.0.0";
const AreaSpec = "autodesk.spec.aec:area-2.0.0";
const VolumeSpec = "autodesk.spec.aec:volume-2.0.0";
const AngleSpec = "autodesk.spec.aec:angle-2.0.0";
const MassSpec = "autodesk.spec.aec.structural:mass-2.0.0";
const DensitySpec = "autodesk.spec.aec:massDensity-2.0.0";
const SpeedSpec = "autodesk.spec.aec:speed-2.0.0";
const TimeSpec = "autodesk.spec.aec:time-2.0.0";
const Add = 1, Subtract = 2, Multiply = 3, Divide = 4, Power = 5, Equal = 6, Greater = 7, Less = 8;
const Sin = 1, Cos = 2, Tan = 3, Asin = 4, Acos = 5, Atan = 6, Exp = 7, Log = 8, Sqrt = 9, If = 10, Or = 11, And = 12,
  Not = 13, Abs = 14, Pi = 16, Round = 18, RoundUp = 19, RoundDown = 20, Ln = 22;

type Node =
  | { t: "num"; value: number; spec: string }
  | { t: "str"; text: string }
  | { t: "paren"; child: Node }
  | { t: "unary"; op: number; child: Node }
  | { t: "binary"; op: number; left: Node; right: Node }
  | { t: "fn"; fn: number; args: Node[]; count?: number }
  | { t: "ref"; id: number }
  | { t: "other" };

const Num = (value: number, spec = NumberSpec): Node => ({ t: "num", value, spec });
const Str = (text: string): Node => ({ t: "str", text });
const Paren = (child: Node): Node => ({ t: "paren", child });
const Unary = (op: number, child: Node): Node => ({ t: "unary", op, child });
const Binary = (op: number, left: Node, right: Node): Node => ({ t: "binary", op, left, right });
const Call = (fn: number, ...args: Node[]): Node => ({ t: "fn", fn, args });
const Ref = (id: number): Node => ({ t: "ref", id });
const Other = (): Node => ({ t: "other" });
const True = Binary(Greater, Num(1), Num(0));
const False = Binary(Less, Num(1), Num(0));

const formulaWalker = walkerOf(["ParameterExpression", "NumberConstantExpression", "StringConstantExpression", "ParenExpression",
  "UnaryOperatorExpression", "BinaryOperatorExpression", "FunctionExpression", "SomethingElse"]);
const ARGUMENTS = ALL_ITEMS_KEY_PREFIX + "FunctionExpression.m_subexpressions";

function tree(root: Node): { walk: Walk; root: number } {
  const walk = new Walk();
  const emit = (node: Node): number => {
    const slot = walk.queue.length;
    walk.queue.push({ ref: 1, num: 2, str: 3, paren: 4, unary: 5, binary: 6, fn: 7, other: 8 }[node.t]);
    const integer = (key: string, value: number) =>
      walk.captures.push(capture(key, CaptureKind.Integer, BigInt(value), 0, null, false, slot, "x", key));
    const child = (key: string, node: Node) => {
      const at = emit(node);
      walk.captures.push(capture(key, CaptureKind.PointerClass, BigInt(walk.queue[at]!), 0, null, false, slot, "x", key, at));
    };
    switch (node.t) {
      case "num":
        walk.captures.push(capture("NumberConstantExpression.m_value", CaptureKind.Real, 0n, node.value, null, false, slot,
          "NumberConstantExpression", "m_value"));
        walk.captures.push(capture("NumberConstantExpression.m_specTypeId", CaptureKind.Text, 0n, 0, node.spec, false, slot,
          "NumberConstantExpression", "m_specTypeId"));
        break;
      case "str":
        walk.captures.push(capture("StringConstantExpression.m_value", CaptureKind.Text, 0n, 0, node.text, false, slot,
          "StringConstantExpression", "m_value"));
        break;
      case "paren":
        child("ParenExpression.m_pSubexpression", node.child);
        break;
      case "unary":
        integer("UnaryOperatorExpression.m_unaryOperator", node.op);
        child("UnaryOperatorExpression.m_pSubexpression", node.child);
        break;
      case "binary":
        integer("BinaryOperatorExpression.m_binaryOperator", node.op);
        child("BinaryOperatorExpression.m_pLeftSubexpression", node.left);
        child("BinaryOperatorExpression.m_pRightSubexpression", node.right);
        break;
      case "fn":
        integer("FunctionExpression.m_function", node.fn);
        integer(ARGUMENTS + "#", node.count ?? node.args.length);
        node.args.forEach((argument, i) => child(ARGUMENTS + "@" + i, argument));
        break;
      case "ref":
        integer("formula-reference", node.id);
        break;
    }
    return slot;
  };
  const rootSlot = emit(root);
  return { walk, root: rootSlot };
}

type Resolve = (id: bigint, depth: number) => Evaluator.Value | null;

function evaluate(root: Node, resolve?: Resolve, depth = Evaluator.MAX_DEPTH): Evaluator.Value | null {
  const built = tree(root);
  const pointer = capture("root", CaptureKind.PointerClass, BigInt(built.walk.queue[built.root]!), 0, null, true, -1, "Root", "root",
    built.root);
  return Evaluator.evaluate(formulaWalker, built.walk, pointer, depth, resolve ?? (() => {
    throw new Error("no reference expected");
  }));
}

function calculate(root: Node): Evaluator.Value {
  const result = evaluate(root);
  assert.ok(result, "the expression retained the stored value");
  return result;
}

function assertValue(expected: number, unit: UnitType, actual: Evaluator.Value): void {
  assert.equal(actual.kind, Evaluator.ValueKind.Number);
  assert.equal(actual.unit, unit);
  assert.ok(Math.abs(actual.number - expected) <= Math.abs(expected) * 1e-12, `${actual.number} != ${expected}`);
}

const assertRefused = (root: Node, code = "unverified-parameter-storage") => assert.equal(refusal(() => evaluate(root)), code);

test("calculates the arithmetic operators and compares numbers", () => {
  for (const [op, left, right, expected] of [[Add, 2, 3, 5], [Subtract, 2, 3, -1], [Multiply, 2, 3, 6], [Divide, 6, 3, 2],
    [Power, 2, 3, 8], [Power, 4, 0.5, 2], [Power, 2, -1, 0.5]]) {
    assertValue(expected!, UnitType.UT_Number, calculate(Binary(op!, Num(left!), Num(right!))));
  }
  for (const [op, left, right, expected] of [[Equal, 2, 2, true], [Equal, 2, 3, false], [Equal, 3, 2, false],
    [Greater, 3, 2, true], [Greater, 2, 3, false], [Greater, 2, 2, false], [Less, 2, 3, true], [Less, 3, 2, false],
    [Less, 2, 2, false]] as const) {
    const value = calculate(Binary(op, Num(left), Num(right)));
    assert.equal(value.kind, Evaluator.ValueKind.Boolean);
    assert.equal(value.number !== 0, expected);
  }
});

test("refuses a comparison Revit may suppress, and any other operator", () => {
  assertRefused(Binary(Greater, Num(1), Num(1.0000000000001)));
  assertRefused(Binary(Less, Num(1, LengthSpec), Num(2)));
  assertRefused(Binary(9, Num(1), Num(2)));
  assertRefused(Binary(0, Num(1), Num(2)));
});

test("negates, groups and reads constants", () => {
  assertValue(-2, UnitType.UT_Number, calculate(Unary(1, Num(2))));
  assertValue(-2, UnitType.UT_Length, calculate(Unary(1, Num(2, LengthSpec))));
  assertValue(10, UnitType.UT_Number, calculate(Binary(Multiply, Paren(Binary(Add, Num(2), Num(3))), Num(2))));
  const text = calculate(Str("abc"));
  assert.equal(text.kind, Evaluator.ValueKind.Text);
  assert.equal(text.text, "abc");
  assertRefused(Unary(2, Num(2)));
  assertRefused(Unary(1, Str("abc")));
});

test("combines the units of the operands", () => {
  const rows: [number, string, string, UnitType][] = [
    [Multiply, NumberSpec, LengthSpec, UnitType.UT_Length], [Multiply, LengthSpec, NumberSpec, UnitType.UT_Length],
    [Multiply, LengthSpec, LengthSpec, UnitType.UT_Area], [Multiply, LengthSpec, AreaSpec, UnitType.UT_Volume],
    [Multiply, AreaSpec, LengthSpec, UnitType.UT_Volume], [Divide, LengthSpec, NumberSpec, UnitType.UT_Length],
    [Divide, LengthSpec, LengthSpec, UnitType.UT_Number], [Divide, AreaSpec, LengthSpec, UnitType.UT_Length],
    [Divide, VolumeSpec, LengthSpec, UnitType.UT_Area], [Divide, VolumeSpec, AreaSpec, UnitType.UT_Length],
    [Add, LengthSpec, LengthSpec, UnitType.UT_Length], [Subtract, AreaSpec, AreaSpec, UnitType.UT_Area],
    [Multiply, DensitySpec, VolumeSpec, UnitType.UT_Mass], [Multiply, VolumeSpec, DensitySpec, UnitType.UT_Mass],
    [Multiply, SpeedSpec, TimeSpec, UnitType.UT_Length], [Multiply, TimeSpec, SpeedSpec, UnitType.UT_Length],
    [Divide, MassSpec, VolumeSpec, UnitType.UT_MassDensity], [Divide, MassSpec, DensitySpec, UnitType.UT_Volume],
    [Divide, LengthSpec, TimeSpec, UnitType.UT_Speed], [Divide, LengthSpec, SpeedSpec, UnitType.UT_TimeInterval],
  ];
  for (const [op, left, right, unit] of rows) {
    const value = calculate(Binary(op, Num(6, left), Num(3, right)));
    assert.equal(value.unit, unit, `${op} ${left} ${right}`);
    assert.equal(value.number, op === Add ? 9 : op === Subtract ? 3 : op === Multiply ? 18 : 2);
  }
  for (const [spec, exponent, unit] of [[LengthSpec, 2, UnitType.UT_Area], [LengthSpec, 3, UnitType.UT_Volume],
    [AreaSpec, 0.5, UnitType.UT_Length], [NumberSpec, 2, UnitType.UT_Number]] as const) {
    assert.equal(calculate(Binary(Power, Num(4, spec), Num(exponent))).unit, unit);
  }
  for (const [op, left, right] of [[Add, LengthSpec, NumberSpec], [Add, LengthSpec, AreaSpec], [Subtract, NumberSpec, LengthSpec],
    [Multiply, AngleSpec, AngleSpec], [Divide, NumberSpec, LengthSpec], [Power, LengthSpec, LengthSpec],
    [Power, LengthSpec, NumberSpec]] as const) {
    assertRefused(Binary(op, Num(4, left), Num(op === Power && right === NumberSpec ? 4 : 3, right)));
  }
});

test("calculates the math functions with their units", () => {
  const rows: [number, number, string, number, UnitType][] = [
    [Sin, 0.5, AngleSpec, 0.479425538604203, UnitType.UT_Number], [Cos, 0.5, AngleSpec, 0.8775825618903728, UnitType.UT_Number],
    [Tan, 0.5, AngleSpec, 0.5463024898437905, UnitType.UT_Number], [Asin, 0.5, NumberSpec, 0.5235987755982989, UnitType.UT_Angle],
    [Acos, 0.5, NumberSpec, 1.0471975511965979, UnitType.UT_Angle], [Atan, 1, NumberSpec, 0.7853981633974483, UnitType.UT_Angle],
    [Exp, 2, NumberSpec, 7.38905609893065, UnitType.UT_Number], [Log, 100, NumberSpec, 2, UnitType.UT_Number],
    [Ln, 10, NumberSpec, 2.302585092994046, UnitType.UT_Number], [Sqrt, 9, NumberSpec, 3, UnitType.UT_Number],
    [Sqrt, 16, AreaSpec, 4, UnitType.UT_Length], [Sqrt, 0, NumberSpec, 0, UnitType.UT_Number],
    [Sqrt, 0, AreaSpec, 0, UnitType.UT_Length], [Asin, 1, NumberSpec, 1.5707963267948966, UnitType.UT_Angle],
    [Asin, -1, NumberSpec, -1.5707963267948966, UnitType.UT_Angle], [Acos, 1, NumberSpec, 0, UnitType.UT_Angle],
    [Acos, -1, NumberSpec, 3.141592653589793, UnitType.UT_Angle], [Abs, -3, LengthSpec, 3, UnitType.UT_Length],
    [Abs, -3, NumberSpec, 3, UnitType.UT_Number],
  ];
  for (const [fn, argument, spec, expected, unit] of rows) assertValue(expected, unit, calculate(Call(fn, Num(argument, spec))));
  assert.equal(calculate(Call(Pi)).number, 3.14159265358979);
});

test("rounds the way the evaluator implements, and refuses rounding near a step", () => {
  for (const [fn, argument, expected] of [[Round, 2.4, 2], [Round, 2.5, 3], [Round, 2.6, 3], [Round, -2.4, -2], [Round, -2.5, -2],
    [Round, -2.6, -3], [Round, 3, 3], [RoundUp, 2.2, 3], [RoundUp, -2.2, -2], [RoundUp, 3, 3], [RoundDown, 2.7, 2],
    [RoundDown, -2.2, -3], [RoundDown, 3, 3]]) {
    assertValue(expected!, UnitType.UT_Number, calculate(Call(fn!, Num(argument!))));
  }
  for (const [fn, argument] of [[Round, 2.4999999999999], [RoundUp, 2.0000000000001], [RoundDown, 2.9999999999999]]) {
    assertRefused(Call(fn!, Num(argument!)));
  }
});

test("selects and combines booleans, evaluating only the operands the result needs", () => {
  assertValue(5, UnitType.UT_Number, calculate(Call(If, True, Num(5), Num(7))));
  assertValue(7, UnitType.UT_Number, calculate(Call(If, False, Num(5), Num(7))));
  for (const [fn, left, right, expected] of [[Or, True, False, true], [Or, False, True, true], [Or, False, False, false],
    [And, True, True, true], [And, True, False, false]] as const) {
    const value = calculate(Call(fn, left, right));
    assert.equal(value.kind, Evaluator.ValueKind.Boolean);
    assert.equal(value.number !== 0, expected);
  }
  assert.equal(calculate(Call(Not, True)).number, 0);
  assert.equal(calculate(Call(Not, False)).number, 1);
  assert.equal(calculate(Call(And, False, Other())).number, 0);
  assert.equal(calculate(Call(Or, True, Other())).number, 1);
  assertValue(5, UnitType.UT_Number, calculate(Call(If, True, Num(5), Other())));
  assertValue(7, UnitType.UT_Number, calculate(Call(If, False, Other(), Num(7))));
  assertRefused(Call(And, True, Other()));
  assertRefused(Call(Or, False, Other()));
});

test("retains the stored value where Revit does not produce one", () => {
  for (const [fn, argument, spec] of [[Sqrt, -1, NumberSpec], [Sqrt, -1, AreaSpec], [Log, 0, NumberSpec], [Log, 1e-10, NumberSpec],
    [Ln, 0, NumberSpec], [Ln, 1e-10, NumberSpec], [Asin, 2, NumberSpec], [Acos, -2, NumberSpec],
    [Tan, 1.5707963267948966, AngleSpec], [Exp, 100, NumberSpec]] as const) {
    assert.equal(evaluate(Call(fn, Num(argument, spec))), null, `${fn}(${argument})`);
  }
  assert.equal(evaluate(Binary(Power, Num(2), Num(1000))), null);
  assert.equal(evaluate(Call(Exp, Num(1e308))), null);
  assert.equal(evaluate(Binary(Power, Num(10), Num(-400))), null);
  assert.equal(evaluate(Binary(Divide, Num(1), Num(0))), null);
  assert.equal(evaluate(Binary(Divide, Num(1), Num(1e-10))), null);
  assert.equal(evaluate(Binary(Add, Call(Sqrt, Num(-1)), Num(1))), null);
  assert.equal(evaluate(Binary(Add, Num(1), Call(Sqrt, Num(-1)))), null);
  assert.equal(evaluate(Call(Sin, Call(Sqrt, Num(-1)))), null);
  assertValue(0, UnitType.UT_Number, calculate(Binary(Power, Num(0), Num(2))));
  for (const [number, exponent] of [[0, 0], [0, -1], [-8, 0.5]]) assertRefused(Binary(Power, Num(number!), Num(exponent!)));
});

test("verifies a stable change outside the comparison tolerance", () => {
  for (const [before, after] of [[1e-9, 0], [0, 1e-9], [1, 1 + 1e-12], [-1, -1 - 1e-12]]) {
    assert.equal(refusal(() => Evaluator.verifyStableChange(before!, after!)), "unverified-parameter-storage");
  }
  for (const [before, after] of [[1, 1], [1, 2], [0, 2e-9], [-1, 1]]) Evaluator.verifyStableChange(before!, after!);
});

test("refuses what neither Revit nor the evaluator defines", () => {
  assertRefused(Call(Sin, Num(0.5)));
  assertRefused(Call(Sqrt, Num(4, LengthSpec)));
  assertRefused(Call(Exp, Num(1, LengthSpec)));
  assertRefused(Call(15, Num(1)));
  assertRefused(Call(0, Num(1)));
  assertRefused({ t: "fn", fn: Sin, args: [Num(0.5, AngleSpec), Num(0.5, AngleSpec)] });
  assertRefused({ t: "fn", fn: Pi, args: [Num(1)] });
  assertRefused({ t: "fn", fn: Sin, args: [Num(0.5, AngleSpec)], count: 0 });
  assertRefused(Call(Sqrt, Str("a")));
  assertRefused(Call(If, Num(1), Num(5), Num(7)));
  assertRefused(Call(Not, Num(1)));
  assertRefused(Binary(Add, Str("a"), Num(1)));
  assertRefused(Binary(Power, Num(0), Num(-1)));
  assertRefused(Num(Number.NaN));
  assertRefused(Num(Number.POSITIVE_INFINITY));
  assertRefused(Num(1, "autodesk.spec.aec:unknownSpec-1.0.0"));
  assertRefused(Other());
  let message = "";
  try {
    evaluate(Binary(Multiply, Num(1e200), Num(1e200)));
  } catch (error) {
    assert.ok(error instanceof RvtWriteRefused);
    assert.equal(error.code, "invalid-parameter-value");
    message = error.message;
  }
  assert.ok(message !== "" && !message.includes("global"));
});

test("resolves references with the remaining depth and refuses an expression deeper than the limit", () => {
  const seen: [bigint, number][] = [];
  const resolve: Resolve = (id, remaining) => {
    seen.push([id, remaining]);
    return Evaluator.value(7, UnitType.UT_Length);
  };
  assertValue(7, UnitType.UT_Length, evaluate(Ref(5), resolve, 10)!);
  assert.deepEqual(seen, [[5n, 9]]);
  seen.length = 0;
  assertValue(14, UnitType.UT_Length, evaluate(Paren(Binary(Add, Ref(6), Ref(7))), resolve, 10)!);
  assert.deepEqual(seen, [[6n, 7], [7n, 7]]);

  let deep = Num(1);
  for (let i = 0; i < Evaluator.MAX_DEPTH - 1; i++) deep = Paren(deep);
  assertValue(1, UnitType.UT_Number, calculate(deep));
  try {
    evaluate(Paren(deep));
    assert.fail("expected a refusal");
  } catch (error) {
    assert.ok(error instanceof RvtWriteRefused);
    assert.equal(error.code, "unverified-parameter-storage");
    assert.match(error.message, /depth/);
  }
});

// ---------------------------------------------------------------------------------------------
// Image references and relocation

test("an image id is -1 or a decimal element id", () => {
  assert.equal(ImportedImageReference.readId("-1"), -1n);
  assert.equal(ImportedImageReference.readId("123"), 123n);
  for (const text of ["", "abc", "-2", "1.5"]) assert.equal(refusal(() => ImportedImageReference.readId(text)), "invalid-parameter-value");
});

function transmission(xml: string): Uint8Array {
  const body = new Uint8Array(4 + xml.length * 2);
  new DataView(body.buffer).setInt32(0, xml.length, true);
  for (let i = 0; i < xml.length; i++) new DataView(body.buffer).setUint16(4 + i * 2, xml.charCodeAt(i), true);
  return body;
}

const reference = (id: string, path: string, type: string, state = "Loaded") =>
  `<ExternalFileReference><ElementId>${id}</ElementId><LastSavedPath>${path}</LastSavedPath>`
  + `<LastSavedPathType>${type}</LastSavedPathType><LastSavedLoadState>${state}</LastSavedLoadState></ExternalFileReference>`;

const inspection = (extra: Partial<Relocation.RelocationInspection>): Relocation.RelocationInspection => ({
  hasPartitionPointClouds: false, imageLinks: [], partitionRevitLinkIds: new Set(), transmissionData: null, ...extra,
});

test("relocation keeps what relative references resolve to", () => {
  const check = (value: Relocation.RelocationInspection, output: string) => {
    try {
      Relocation.validateExternalReferenceRelocation(value, "/m/a/model.rvt", output);
      return null;
    } catch (error) {
      if (error instanceof RvtWriteRefused) return error.code;
      throw error;
    }
  };
  const empty = inspection({});
  assert.equal(check(empty, "/m/b/out.rvt"), null);
  assert.equal(check(inspection({ hasPartitionPointClouds: true }), "/m/a/./out.rvt"), null);
  assert.equal(check(inspection({ hasPartitionPointClouds: true }), "/m/b/out.rvt"), "relative-reference-relocation");

  const relativeImage = inspection({ imageLinks: [{ id: 5n, location: { path: "img/x.png", pathType: "Relative" } }] });
  assert.equal(check(relativeImage, "/m/a/out.rvt"), null);
  assert.equal(check(relativeImage, "/m/b/out.rvt"), "relative-reference-relocation");
  assert.equal(check(inspection({ imageLinks: [{ id: 5n, location: { path: "/abs/x.png", pathType: "Absolute" } }] }), "/m/b/out.rvt"), null);
  assert.equal(check(inspection({ imageLinks: [{ id: 5n, location: null }] }), "/m/a/out.rvt"), "relative-reference-relocation");
  assert.equal(check(inspection({ imageLinks: [{ id: 5n, location: { path: "x.png", pathType: "Odd" } }] }), "/m/a/out.rvt"), null);
  assert.equal(check(inspection({ imageLinks: [{ id: 5n, location: { path: "x.png", pathType: "Odd" } }] }), "/m/b/out.rvt"),
    "relative-reference-relocation");

  assert.equal(check(inspection({ partitionRevitLinkIds: new Set([9n]) }), "/m/b/out.rvt"), "missing-metadata");
  assert.equal(check(inspection({ partitionRevitLinkIds: new Set([9n]) }), "/m/a/out.rvt"), null);

  const xml = (body: string) => transmission(`<?xml version="1.0" encoding="utf-16"?><TransmissionData>${body}</TransmissionData>`);
  assert.equal(check(inspection({ transmissionData: xml(reference("9", "/links/l.rvt", "Absolute")), partitionRevitLinkIds: new Set([9n]) }),
    "/m/b/out.rvt"), null);
  assert.equal(check(inspection({ transmissionData: xml(reference("9", "links/l.rvt", "Relative")) }), "/m/b/out.rvt"),
    "relative-reference-relocation");
  assert.equal(check(inspection({ transmissionData: xml(reference("9", "links/l.rvt", "Relative", "Imported")) }), "/m/b/out.rvt"), null);
  assert.equal(check(inspection({ transmissionData: xml(reference("9", "../a/l.rvt", "Relative")) }), "/m/a/out.rvt"), null);
  assert.equal(check(inspection({ transmissionData: xml(reference("8", "/links/l.rvt", "Absolute")), partitionRevitLinkIds: new Set([9n]) }),
    "/m/b/out.rvt"), "missing-metadata");
  assert.equal(check(inspection({ transmissionData: transmission("<!DOCTYPE x><TransmissionData/>") }), "/m/b/out.rvt"),
    "unreadable-transmission-data");
  assert.equal(check(inspection({ transmissionData: transmission("<TransmissionData><a></TransmissionData>") }), "/m/a/out.rvt"), null);
  assert.equal(check(inspection({ transmissionData: transmission("<TransmissionData><a></TransmissionData>") }), "/m/b/out.rvt"),
    "unreadable-transmission-data");
});

test("transmission references and paths read like .NET", () => {
  const entries = Relocation.tryParseTransmissionReferences(transmission(
    "<TransmissionData><!-- c --><ExternalFileReference><ElementId> 12 </ElementId><LastSavedPath>a&amp;b<![CDATA[<c>]]>&#65;</LastSavedPath>"
    + "</ExternalFileReference></TransmissionData>"));
  assert.ok(entries);
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.elementId, " 12 ");
  assert.equal(entries[0]!.lastSavedPath, "a&b<c>A");
  assert.equal(Relocation.tryParseTransmissionReferences(transmission("<Other/>")), null);
  assert.equal(Relocation.tryParseTransmissionReferences(new Uint8Array([1, 0, 0])), null);
  assert.equal(Relocation.directoryName("/m/a/model.rvt"), "/m/a");
  assert.equal(Relocation.directoryName("/model.rvt"), "/");
  assert.equal(Relocation.directoryName("/"), "");
  assert.equal(Relocation.getFullPath("/m/a/../b/./c//d"), "/m/b/c/d");
  assert.ok(Relocation.sameDirectory("/m/a", "/m/a/"));
  assert.ok(!Relocation.sameDirectory("/m/a", "/m/b"));
  assert.ok(!Relocation.sameDirectory("", "/m/b"));
});
