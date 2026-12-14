/**
 * Revit sheets through rvt-prt, run as a separate, user-installed program.
 *
 *   npm run rvt:sheets -- list <model.rvt>
 *   npm run rvt:sheets -- print <model.rvt> <output> [--format pdf|dwfx|dxf] [--sheet A102 ...]
 *   npm run rvt:sheets -- compare <revit-export> <rvt-prt-drawing> [--sheet A102 ...]
 *
 * Options: --rvt-prt <path> (else RVT_PRT, else rvt-prt on the PATH),
 * --sheet-timeout <s> (default 90), --memory-limit <GB> (default 4).
 *
 * The model is never changed and an existing output is never replaced.
 * rvt-prt is Apache-2.0 but depends on PyMuPDF (AGPL-3.0); see
 * docs/rvt-sheets.md. Its prints are a preview, not Revit's own output.
 */

import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { compareDrawings, listSheets, locateRvtPrt, printSheets, RvtPrtError, TESTED_RVT_PRT_VERSION } from "./lib/rvt-prt.ts";
import { fail } from "./lib/rvt-write-output.ts";

const args = process.argv.slice(2);
const options = new Map<string, string[]>();
const positional: string[] = [];
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i]!;
  if (arg.startsWith("--")) {
    const value = args[i + 1];
    if (value === undefined || value.startsWith("--")) fail(`${arg} needs a value.`);
    options.set(arg, [...(options.get(arg) ?? []), value]);
    i += 1;
  } else positional.push(arg);
}
const known = new Set(["--rvt-prt", "--format", "--sheet", "--sheet-timeout", "--memory-limit"]);
for (const name of options.keys()) if (!known.has(name)) fail(`Unknown option ${name}.`);
const one = (name: string) => options.get(name)?.at(-1);
const number = (name: string, fallback: number) => {
  const text = one(name);
  if (text === undefined) return fallback;
  const value = Number(text);
  if (!Number.isFinite(value) || value <= 0) fail(`${name} must be a positive number.`);
  return value;
};

const usage =
  "Usage: rvt-sheets list <model.rvt>\n" +
  "       rvt-sheets print <model.rvt> <output> [--format pdf|dwfx|dxf] [--sheet NUMBER ...]\n" +
  "       rvt-sheets compare <revit-export> <rvt-prt-drawing> [--sheet NUMBER ...]\n" +
  "Options: --rvt-prt PATH, --sheet-timeout SECONDS (90), --memory-limit GB (4)";
const [command, first, second] = positional;
if (!command || !first) fail(usage);

try {
  const tool = locateRvtPrt(one("--rvt-prt"));
  if (!tool.tested) console.error(`rvt-prt ${tool.version} is not the tested ${TESTED_RVT_PRT_VERSION}; its output may differ.`);
  const sheets = options.get("--sheet") ?? [];
  if (command === "list" && positional.length === 2) {
    console.log(JSON.stringify({ rvtPrt: tool.version, sheets: listSheets(tool, resolve(first)) }, null, 2));
  } else if (command === "print" && second && positional.length === 3) {
    const output = resolve(second);
    if (existsSync(output)) fail(`${output} already exists; an existing file or folder is never replaced.`);
    const format = (one("--format") ?? (/\.(pdf|dwfx)$/i.exec(output)?.[1]?.toLowerCase() || "pdf")) as "pdf" | "dwfx" | "dxf";
    if (!["pdf", "dwfx", "dxf"].includes(format)) fail("--format must be pdf, dwfx or dxf.");
    const report = printSheets(tool, resolve(first), {
      output,
      format,
      sheets,
      sheetTimeout: number("--sheet-timeout", 90),
      memoryLimitGb: number("--memory-limit", 4),
    });
    console.log(JSON.stringify({ rvtPrt: tool.version, output, format, sheets, report: report.trim() }, null, 2));
  } else if (command === "compare" && second && positional.length === 3) {
    console.log(JSON.stringify({ rvtPrt: tool.version, scores: compareDrawings(tool, resolve(first), resolve(second), sheets) }, null, 2));
  } else {
    fail(usage);
  }
} catch (error) {
  if (!(error instanceof RvtPrtError)) throw error;
  if (error.stderr) console.error(error.stderr.trim().split("\n").slice(-20).join("\n"));
  fail(error.message, 3);
}
