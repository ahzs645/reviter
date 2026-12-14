/**
 * Read or write one parameter of an element in an RVT file without Revit,
 * after RvtIO's `set-parameter` command.
 *
 *   npm run rvt:set-parameter -- <source.rvt> <elementId> <PARAMETER>
 *   npm run rvt:set-parameter -- <source.rvt> <output.rvt> <elementId> <PARAMETER> <value> [--allow-relocation]
 *
 * PARAMETER is a built-in name or the positive element id of a project or
 * shared parameter definition:
 * - ALL_MODEL_MARK, ALL_MODEL_INSTANCE_COMMENTS (walls, family instances);
 *   ALL_MODEL_TYPE_MARK, ALL_MODEL_TYPE_COMMENTS, ALL_MODEL_DESCRIPTION,
 *   ALL_MODEL_MANUFACTURER, ALL_MODEL_MODEL, ALL_MODEL_URL, FIRE_RATING
 *   (wall and family types);
 * - DATUM_TEXT (the name of a level, grid or multi-segment grid);
 * - PROJECT_NAME, PROJECT_NUMBER, PROJECT_ADDRESS, CLIENT_NAME,
 *   PROJECT_STATUS, PROJECT_ISSUE_DATE (Project Information; the element id
 *   is not used and may be 0);
 * - a positive id: a text, integer or Yes/No project or shared parameter.
 *
 * Anything the checks cannot prove safe is refused (exit code 3, with
 * RvtIO's refusal code). The source is never changed and an existing output
 * is never replaced.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { DATUM_TEXT, readDatumName, setDatumName } from "../lib/reviter/rvt-write/datum-name.ts";
import { ELEMENT_TEXT_PARAMETERS, readElementText, setElementText, type ElementTextParameter } from "../lib/reviter/rvt-write/element-text.ts";
import { PROJECT_INFO_FIELDS, readProjectInfoField, setProjectInfoField, type ProjectInfoField } from "../lib/reviter/rvt-write/project-info.ts";
import { RvtWriteRefused } from "../lib/reviter/rvt-write/source.ts";
import { readUserParameter, setUserParameter } from "../lib/reviter/rvt-write/user-parameter.ts";
import { checkNewOutput, fail, writeNewFile } from "./lib/rvt-write-output.ts";

const args = process.argv.slice(2);
const allowRelocation = args.includes("--allow-relocation");
const positional = args.filter((arg) => arg !== "--allow-relocation");
const names = [...Object.keys(ELEMENT_TEXT_PARAMETERS), "DATUM_TEXT", ...Object.keys(PROJECT_INFO_FIELDS)];

if (positional.length !== 3 && positional.length !== 5) {
  fail(
    "Usage: rvt-set-parameter <source.rvt> <elementId> <PARAMETER>\n" +
      "       rvt-set-parameter <source.rvt> <output.rvt> <elementId> <PARAMETER> <value> [--allow-relocation]\n" +
      `PARAMETER: ${names.join(", ")}, or the positive id of a project or shared parameter`,
  );
}

function integer(text: string, what: string): bigint {
  if (!/^-?\d+$/.test(text)) fail(`${what} '${text}' is not an integer.`);
  return BigInt(text);
}

type Writer = {
  read: (bytes: Uint8Array) => unknown;
  write: (bytes: Uint8Array, value: string) => { bytes: Uint8Array; changedStreams: string[]; previous?: unknown };
};

function writer(id: bigint, parameter: string): Writer {
  if (parameter in ELEMENT_TEXT_PARAMETERS) {
    const name = parameter as ElementTextParameter;
    return { read: (bytes) => readElementText(bytes, id, name), write: (bytes, value) => setElementText(bytes, id, name, value) };
  }
  if (parameter === "DATUM_TEXT" || parameter === String(DATUM_TEXT)) {
    return { read: (bytes) => readDatumName(bytes, id), write: (bytes, value) => setDatumName(bytes, id, value) };
  }
  if (parameter in PROJECT_INFO_FIELDS) {
    const field = parameter as ProjectInfoField;
    return { read: (bytes) => readProjectInfoField(bytes, field), write: (bytes, value) => setProjectInfoField(bytes, field, value) };
  }
  if (/^\d+$/.test(parameter) && BigInt(parameter) > 0n) {
    const definition = BigInt(parameter);
    return { read: (bytes) => readUserParameter(bytes, id, definition), write: (bytes, value) => setUserParameter(bytes, id, definition, value) };
  }
  return fail(`Unknown parameter '${parameter}'. Use one of ${names.join(", ")}, or a positive parameter id.`);
}

const source = resolve(positional[0]!);
try {
  if (positional.length === 3) {
    const id = integer(positional[1]!, "Element id");
    const value = writer(id, positional[2]!).read(new Uint8Array(readFileSync(source)));
    console.log(JSON.stringify({ element: id.toString(), parameter: positional[2], value }, null, 2));
    process.exit(0);
  }
  const id = integer(positional[2]!, "Element id");
  const chosen = writer(id, positional[3]!);
  const output = checkNewOutput(source, positional[1]!, allowRelocation);
  const result = chosen.write(new Uint8Array(readFileSync(source)), positional[4]!);
  if (!result.changedStreams.length) {
    console.log(JSON.stringify({ element: id.toString(), parameter: positional[3], unchanged: true, note: "The value already matched; nothing was written." }, null, 2));
    process.exit(0);
  }
  writeNewFile(output, result.bytes);
  console.log(
    JSON.stringify({ output, ...result }, (key, value) => (key === "bytes" ? undefined : typeof value === "bigint" ? value.toString() : value), 2),
  );
} catch (error) {
  if (!(error instanceof RvtWriteRefused)) throw error;
  fail(`error [${error.code}]: ${error.message}`, 3);
}
