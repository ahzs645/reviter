/**
 * Shared output rules for the RVT write commands: the source is never changed,
 * an existing file is never replaced, and the output stays in the source's
 * folder unless the caller accepts a move (relative links resolve from there).
 */

import { existsSync, linkSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";

export function fail(message: string, code = 2): never {
  console.error(message);
  process.exit(code);
}

/** Checks an output path before any work is done; returns it resolved. */
export function checkNewOutput(source: string, outputArg: string, allowRelocation: boolean): string {
  const output = resolve(outputArg);
  if (output === resolve(source)) fail("The output must be a new file; the source is never changed.");
  if (existsSync(output)) fail(`${output} already exists; an existing file is never replaced.`);
  if (!allowRelocation && dirname(output) !== dirname(resolve(source))) {
    fail("The output is in another folder, which can change where relative links resolve. Pass --allow-relocation to accept that.");
  }
  return output;
}

/** Writes beside the output, then links into place: linking fails rather than replace a file. */
export function writeNewFile(output: string, bytes: Uint8Array): void {
  const temporary = join(dirname(output), `.${basename(output)}.${randomBytes(6).toString("hex")}.tmp`);
  writeFileSync(temporary, bytes, { flag: "wx" });
  try {
    linkSync(temporary, output);
  } catch (error) {
    unlinkSync(temporary);
    if ((error as NodeJS.ErrnoException).code === "EEXIST") fail(`${output} appeared while writing; it was not replaced.`);
    throw error;
  }
  unlinkSync(temporary);
}
