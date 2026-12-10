/**
 * Read or write the Project Information text fields of an RVT file without Revit.
 *
 *   npm run rvt:project-info -- <source.rvt>
 *   npm run rvt:project-info -- <source.rvt> <output.rvt> <FIELD> <value> [--allow-relocation]
 *
 * FIELD is one of PROJECT_NAME, PROJECT_NUMBER, PROJECT_ADDRESS, CLIENT_NAME,
 * PROJECT_STATUS, PROJECT_ISSUE_DATE. The source is never changed and an
 * existing output is never replaced. The output must sit in the source's
 * folder unless --allow-relocation is given, because a move can change where
 * relative links resolve.
 */

import { existsSync, linkSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";

import {
  PROJECT_INFO_FIELDS,
  readProjectInfoField,
  RvtWriteRefused,
  setProjectInfoField,
  type ProjectInfoField,
} from "../lib/reviter/rvt-write/project-info.ts";

const args = process.argv.slice(2);
const allowRelocation = args.includes("--allow-relocation");
const positional = args.filter((arg) => arg !== "--allow-relocation");
const fields = Object.keys(PROJECT_INFO_FIELDS) as ProjectInfoField[];

function fail(message: string, code = 2): never {
  console.error(message);
  process.exit(code);
}

if (positional.length !== 1 && positional.length !== 4) {
  fail(
    "Usage: rvt-project-info <source.rvt> [<output.rvt> <FIELD> <value> [--allow-relocation]]\n" +
      `FIELD: ${fields.join(", ")}`,
  );
}

const source = resolve(positional[0]!);
const bytes = new Uint8Array(readFileSync(source));

try {
  if (positional.length === 1) {
    const values: Record<string, string | { refused: string }> = {};
    for (const field of fields) {
      try {
        values[field] = readProjectInfoField(bytes, field);
      } catch (error) {
        if (!(error instanceof RvtWriteRefused)) throw error;
        values[field] = { refused: `${error.code}: ${error.message}` };
      }
    }
    console.log(JSON.stringify(values, null, 2));
    process.exit(0);
  }

  const output = resolve(positional[1]!);
  const field = positional[2] as ProjectInfoField;
  if (!fields.includes(field)) fail(`Unknown field '${field}'. Use one of ${fields.join(", ")}.`);
  if (output === source) fail("The output must be a new file; the source is never changed.");
  if (existsSync(output)) fail(`${output} already exists; an existing file is never replaced.`);
  if (!allowRelocation && dirname(output) !== dirname(source)) {
    fail("The output is in another folder, which can change where relative links resolve. Pass --allow-relocation to accept that.");
  }

  const result = setProjectInfoField(bytes, field, positional[3]!);
  // Write beside the output, then link into place: link fails rather than replace an existing file.
  const temporary = join(dirname(output), `.${basename(output)}.${randomBytes(6).toString("hex")}.tmp`);
  writeFileSync(temporary, result.bytes, { flag: "wx" });
  try {
    linkSync(temporary, output);
  } catch (error) {
    unlinkSync(temporary);
    if ((error as NodeJS.ErrnoException).code === "EEXIST") fail(`${output} appeared while writing; it was not replaced.`);
    throw error;
  }
  unlinkSync(temporary);
  console.log(
    JSON.stringify(
      {
        output,
        release: result.release,
        element: result.elementId.toString(),
        partition: result.partition,
        field: result.field,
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
