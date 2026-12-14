/**
 * Read or write parameters in an RVT project or RFA family without Revit,
 * after RvtIO's `set-parameter`, `set-family-parameter` and `edit-parameters`
 * commands.
 *
 *   npm run rvt:set-parameter -- <source.rvt> <elementId> <PARAMETER>
 *   npm run rvt:set-parameter -- <source.rvt> <output.rvt> <elementId> <PARAMETER> <value> [--allow-relocation]
 *   npm run rvt:set-parameter -- <source.rvt> <output.rvt> <elementId> <PARAMETER> --clear [--allow-relocation]
 *   npm run rvt:set-parameter -- <source.rfa> <output.rfa> <type name> <PARAMETER> <value> [--allow-relocation]
 *   npm run rvt:set-parameter -- <source.rvt|.rfa> <output> --edits <edits.json> [--allow-relocation]
 *
 * Writing goes through the port of RvtIO's writer (lib/reviter/rvt-write/rvtio),
 * so every parameter RvtIO writes is supported, with RvtIO's checks and refusal
 * codes: built-in parameters by name (ALL_MODEL_MARK, ALL_MODEL_TYPE_MARK,
 * ALL_MODEL_COST, DATUM_TEXT, LEVEL_ELEV, WALL_USER_HEIGHT_PARAM, PROJECT_NAME,
 * ALL_MODEL_IMAGE, ...) or id, and project, shared and global parameters by the
 * positive element id of their definition, with units ("3000 mm"), Yes/No,
 * integers, materials and family-type references (an element id, or -1 for
 * none). `--clear` clears a shared parameter that hides when it has no value.
 * In a family document the third argument names the family type.
 * Project Information fields may be given element id 0.
 *
 * The edits file is RvtIO's: a JSON array of `{ "elementId", "parameterId",
 * "value" }` (or `"typeName"` for a family), value null to clear; parameterId
 * may also be a built-in name.
 *
 * Reading (three arguments) uses Reviter's element readers: Mark, Comments,
 * the type identity fields, DATUM_TEXT, Project Information and text,
 * integer or Yes/No user parameters.
 *
 * Anything the checks cannot prove safe is refused (exit code 3, with
 * RvtIO's refusal code). The source is never changed and an existing output
 * is never replaced.
 */

import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, extname, resolve } from "node:path";

import { DATUM_TEXT, readDatumName } from "../lib/reviter/rvt-write/datum-name.ts";
import { ELEMENT_TEXT_PARAMETERS, readElementText, type ElementTextParameter } from "../lib/reviter/rvt-write/element-text.ts";
import { PROJECT_INFO_FIELDS, readProjectInfoField, type ProjectInfoField } from "../lib/reviter/rvt-write/project-info.ts";
import { openRvtForWrite, recordClass, RvtWriteRefused, scanProjectRecords } from "../lib/reviter/rvt-write/source.ts";
import { readUserParameter } from "../lib/reviter/rvt-write/user-parameter.ts";
import { parseParameterId, setFamilyParameters, setParameters, type WriteResult } from "../lib/reviter/rvt-write/rvtio/rvt-writer.ts";
import { checkNewOutput, fail, writeNewFile } from "./lib/rvt-write-output.ts";

const args = process.argv.slice(2);
const allowRelocation = args.includes("--allow-relocation");
const clear = args.includes("--clear");
const editsAt = args.indexOf("--edits");
const editsFile = editsAt >= 0 ? args[editsAt + 1] : undefined;
const positional = args.filter((arg, i) => !arg.startsWith("--") && !(editsAt >= 0 && i === editsAt + 1));
const readNames = [...Object.keys(ELEMENT_TEXT_PARAMETERS), "DATUM_TEXT", ...Object.keys(PROJECT_INFO_FIELDS)];
const usage =
  "Usage: rvt-set-parameter <source.rvt> <elementId> <PARAMETER>\n" +
  "       rvt-set-parameter <source.rvt> <output.rvt> <elementId> <PARAMETER> (<value> | --clear) [--allow-relocation]\n" +
  "       rvt-set-parameter <source.rfa> <output.rfa> <type name> <PARAMETER> (<value> | --clear) [--allow-relocation]\n" +
  "       rvt-set-parameter <source> <output> --edits <edits.json> [--allow-relocation]\n" +
  "PARAMETER: a BuiltInParameter name or id, or the positive id of a project, shared or global parameter";

const writing = editsFile !== undefined ? positional.length === 2 : positional.length === (clear ? 4 : 5);
if (!writing && (positional.length !== 3 || clear || editsAt >= 0)) fail(usage);

function integer(text: string, what: string): bigint {
  if (!/^-?\d+$/.test(text)) fail(`${what} '${text}' is not an integer.`);
  return BigInt(text);
}

function parameterOf(text: string): bigint {
  try {
    return parseParameterId(text);
  } catch {
    return fail(`Unknown parameter '${text}'. Use a BuiltInParameter name or id, or a positive parameter id.`);
  }
}

function read(bytes: Uint8Array, id: bigint, parameter: string): unknown {
  if (parameter in ELEMENT_TEXT_PARAMETERS) return readElementText(bytes, id, parameter as ElementTextParameter);
  if (parameter === "DATUM_TEXT" || parameter === String(DATUM_TEXT)) return readDatumName(bytes, id);
  if (parameter in PROJECT_INFO_FIELDS) return readProjectInfoField(bytes, parameter as ProjectInfoField);
  if (/^\d+$/.test(parameter) && BigInt(parameter) > 0n) return readUserParameter(bytes, id, BigInt(parameter));
  return fail(`Reading '${parameter}' is not supported. Read one of ${readNames.join(", ")}, or a positive parameter id.`);
}

/** The ProjectInfo element, for Project Information edits given element id 0. */
function projectInfoId(bytes: Uint8Array): bigint {
  const source = openRvtForWrite(bytes);
  const found = new Set<bigint>();
  scanProjectRecords(source, (_partition, record) => {
    if (record.channel === 102 && record.body.length >= 2 && source.walker.className(recordClass(record.body)) === "ProjectInfo") {
      found.add(record.owner);
    }
  });
  if (found.size !== 1) fail("The project's Project Information element could not be identified; give its element id.");
  return [...found][0]!;
}

/** RvtIO's `FileIdentity.SameFile`: the same device and inode for two files, else the same path with links resolved. */
function sameFile(first: string, second: string): boolean {
  const a = resolve(first);
  const b = resolve(second);
  try {
    const sa = statSync(a, { bigint: true });
    const sb = statSync(b, { bigint: true });
    if (sa.isFile() && sb.isFile()) return sa.dev === sb.dev && sa.ino === sb.ino;
  } catch {
    // Missing files compare by path.
  }
  return realPath(a) === realPath(b);
}

function realPath(path: string): string {
  let existing = path;
  let rest = "";
  while (!existsSync(existing) && dirname(existing) !== existing) {
    rest = `/${existing.slice(dirname(existing).length).replace(/^\//, "")}${rest}`;
    existing = dirname(existing);
  }
  try {
    return realpathSync(existing) + rest;
  } catch {
    return path;
  }
}

type BatchEdit = { elementId?: unknown; typeName?: unknown; parameterId?: unknown; value?: unknown };

function readEdits(path: string, family: boolean) {
  const entries = JSON.parse(readFileSync(path, "utf8")) as BatchEdit[];
  if (!Array.isArray(entries) || entries.length === 0) fail("Expected a non-empty array of edits.");
  return entries.map((entry, i) => {
    const parameter = typeof entry.parameterId === "number" ? String(entry.parameterId) : String(entry.parameterId ?? "");
    const value = entry.value;
    if (value !== null && typeof value !== "string") fail(`Edit ${i + 1} must have a string or null value.`);
    if (family) {
      if (typeof entry.typeName !== "string" || !entry.typeName.trim()) fail(`Edit ${i + 1} requires a family typeName.`);
      return { familyTypeName: entry.typeName, parameterId: parameterOf(parameter), value };
    }
    if (typeof entry.elementId !== "number" && typeof entry.elementId !== "string") fail(`Edit ${i + 1} requires an elementId.`);
    return { elementId: integer(String(entry.elementId), "Element id"), parameterId: parameterOf(parameter), value };
  });
}

const source = resolve(positional[0]!);
try {
  const bytes = new Uint8Array(readFileSync(source));
  if (!writing) {
    const id = integer(positional[1]!, "Element id");
    console.log(JSON.stringify({ element: id.toString(), parameter: positional[2], value: read(bytes, id, positional[2]!) }, null, 2));
    process.exit(0);
  }
  const output = checkNewOutput(source, positional[1]!, allowRelocation);
  const family = extname(source).toLowerCase() === ".rfa";
  const options = { sourcePath: source, outputPath: output, sameFile };
  let result: WriteResult;
  let target: Record<string, unknown>;
  if (editsFile !== undefined) {
    const edits = readEdits(editsFile, family);
    target = { edits: edits.length };
    result = family
      ? setFamilyParameters(bytes, edits as { familyTypeName: string; parameterId: bigint; value: string | null }[], options)
      : setParameters(bytes, edits as { elementId: bigint; parameterId: bigint; value: string | null }[], options);
  } else {
    const parameterId = parameterOf(positional[3]!);
    const value = clear ? null : positional[4]!;
    if (family) {
      target = { familyType: positional[2], parameter: positional[3] };
      result = setFamilyParameters(bytes, [{ familyTypeName: positional[2]!, parameterId, value }], options);
    } else {
      let id = integer(positional[2]!, "Element id");
      if (id === 0n && positional[3]! in PROJECT_INFO_FIELDS) id = projectInfoId(bytes);
      target = { element: id.toString(), parameter: positional[3] };
      result = setParameters(bytes, [{ elementId: id, parameterId, value }], options);
    }
  }
  if (!result.changedStreams.length) {
    console.log(JSON.stringify({ ...target, unchanged: true, note: "The value already matched; nothing was written." }, null, 2));
    process.exit(0);
  }
  writeNewFile(output, result.bytes);
  console.log(JSON.stringify({ output, ...target, ...result }, (key, value) =>
    (key === "bytes" ? undefined : typeof value === "bigint" ? value.toString() : value), 2));
} catch (error) {
  if (error instanceof RvtWriteRefused) fail(`error [${error.code}]: ${error.message}`, 3);
  if (error instanceof RangeError || error instanceof SyntaxError) fail(`error: ${error.message}`);
  throw error;
}
