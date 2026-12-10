/**
 * Read or write Mark and Comments on a wall of an RVT file without Revit.
 *
 *   npm run rvt:element-text -- <source.rvt> <elementId>
 *   npm run rvt:element-text -- <source.rvt> <output.rvt> <elementId> <PARAMETER> <value> [--allow-relocation]
 *
 * PARAMETER is ALL_MODEL_MARK or ALL_MODEL_INSTANCE_COMMENTS. Only straight
 * walls (SWall) of the main model are written; anything the checks cannot
 * prove safe is refused (exit code 3). The source is never changed and an
 * existing output is never replaced.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  ELEMENT_TEXT_PARAMETERS,
  readElementText,
  setElementText,
  type ElementTextParameter,
} from "../lib/reviter/rvt-write/element-text.ts";
import { RvtWriteRefused } from "../lib/reviter/rvt-write/source.ts";
import { checkNewOutput, fail, writeNewFile } from "./lib/rvt-write-output.ts";

const args = process.argv.slice(2);
const allowRelocation = args.includes("--allow-relocation");
const positional = args.filter((arg) => arg !== "--allow-relocation");
const parameters = Object.keys(ELEMENT_TEXT_PARAMETERS) as ElementTextParameter[];

function elementId(text: string): bigint {
  if (!/^-?\d+$/.test(text)) fail(`Element id '${text}' is not an integer.`);
  return BigInt(text);
}

if (positional.length !== 2 && positional.length !== 5) {
  fail(
    "Usage: rvt-element-text <source.rvt> <elementId>\n" +
      "       rvt-element-text <source.rvt> <output.rvt> <elementId> <PARAMETER> <value> [--allow-relocation]\n" +
      `PARAMETER: ${parameters.join(", ")}`,
  );
}

const source = resolve(positional[0]!);

try {
  if (positional.length === 2) {
    const id = elementId(positional[1]!);
    const bytes = new Uint8Array(readFileSync(source));
    const values: Record<string, string | null | { refused: string }> = {};
    for (const parameter of parameters) {
      try {
        values[parameter] = readElementText(bytes, id, parameter);
      } catch (error) {
        if (!(error instanceof RvtWriteRefused)) throw error;
        values[parameter] = { refused: `${error.code}: ${error.message}` };
      }
    }
    console.log(JSON.stringify({ element: id.toString(), ...values }, null, 2));
    process.exit(0);
  }

  const id = elementId(positional[2]!);
  const parameter = positional[3] as ElementTextParameter;
  if (!parameters.includes(parameter)) fail(`Unknown parameter '${parameter}'. Use one of ${parameters.join(", ")}.`);
  const output = checkNewOutput(source, positional[1]!, allowRelocation);
  const bytes = new Uint8Array(readFileSync(source));
  const result = setElementText(bytes, id, parameter, positional[4]!);
  writeNewFile(output, result.bytes);
  console.log(
    JSON.stringify(
      {
        output,
        release: result.release,
        element: result.elementId.toString(),
        partition: result.partition,
        parameter: result.parameter,
        previous: result.previous,
        value: result.value,
        changedStreams: result.changedStreams,
      },
      null,
      2,
    ),
  );
} catch (error) {
  if (error instanceof RvtWriteRefused) fail(`Refused (${error.code}): ${error.message}`, 3);
  throw error;
}
