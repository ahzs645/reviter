/**
 * rvt-prt as an external tool: Reviter runs the `rvt-prt` program the user
 * installed and reads what it prints. No rvt-prt code is bundled.
 *
 * Licensing: rvt-prt itself is Apache-2.0, but it draws PDFs with PyMuPDF,
 * which is AGPL-3.0 (or a commercial licence from Artifex). Keeping rvt-prt a
 * separately installed program keeps PyMuPDF out of Reviter's own code and
 * bundle. Anyone who redistributes rvt-prt, or runs it as part of a network
 * service, takes on PyMuPDF's licence for that; see docs/rvt-sheets.md.
 *
 * rvt-prt's prints are its own reconstruction and do not yet match Revit's
 * (its README says so). The sheets it draws are a preview; `compare` against
 * Revit's own exports of the same sheets is how they are measured.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

/** The rvt-prt release these commands and their JSON were checked against. */
export const TESTED_RVT_PRT_VERSION = "0.2.0";

export type RvtPrtSheet = {
  number: string;
  name: string;
  size_in?: [number, number];
  viewports?: Array<{ detail?: string; view?: string; scale?: string }>;
};

export class RvtPrtError extends Error {
  readonly stderr: string;
  constructor(message: string, stderr = "") {
    super(message);
    this.name = "RvtPrtError";
    this.stderr = stderr;
  }
}

export type RvtPrt = { executable: string; version: string; tested: boolean };

/**
 * Finds rvt-prt: the given path, else `RVT_PRT`, else `rvt-prt` on the PATH.
 * Reports its version and whether it is the tested release.
 */
export function locateRvtPrt(executable = process.env.RVT_PRT || "rvt-prt"): RvtPrt {
  const run = spawnSync(executable, ["--version"], { encoding: "utf8" });
  if (run.error || run.status !== 0) {
    throw new RvtPrtError(
      `rvt-prt was not found at '${executable}'. Install it from https://github.com/puzzbobb/rvt-prt (version ${TESTED_RVT_PRT_VERSION}) ` +
        "and pass its path with --rvt-prt or the RVT_PRT environment variable.",
    );
  }
  const version = /^rvt-prt\s+(\S+)/.exec(run.stdout.trim())?.[1];
  if (!version) throw new RvtPrtError(`'${executable} --version' did not report an rvt-prt version.`);
  return { executable, version, tested: version === TESTED_RVT_PRT_VERSION };
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/**
 * Runs rvt-prt on a model and confirms afterwards that the model's bytes did
 * not change (Reviter never alters a source model).
 */
function runOnModel(tool: RvtPrt, model: string, args: string[], timeoutMs: number): string {
  const before = sha256(model);
  const run = spawnSync(tool.executable, args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, timeout: timeoutMs });
  if (sha256(model) !== before) throw new RvtPrtError(`rvt-prt changed the source model ${model}.`);
  if (run.error) throw new RvtPrtError(`rvt-prt did not finish: ${run.error.message}`, run.stderr ?? "");
  if (run.status !== 0) throw new RvtPrtError(`rvt-prt ${args[0]} failed (exit ${run.status}).`, run.stderr ?? "");
  return run.stdout;
}

/** The sheets of a model and the views placed on each (`rvt-prt list --json`). */
export function listSheets(tool: RvtPrt, model: string, timeoutMs = 30 * 60_000): RvtPrtSheet[] {
  const output = runOnModel(tool, model, ["list", model, "--json"], timeoutMs);
  let sheets: unknown;
  try {
    sheets = JSON.parse(output);
  } catch {
    throw new RvtPrtError("rvt-prt list did not print JSON.");
  }
  if (!Array.isArray(sheets) || sheets.some((sheet) => typeof sheet?.number !== "string" || typeof sheet?.name !== "string")) {
    throw new RvtPrtError(`rvt-prt list printed JSON of an unexpected shape (checked against ${TESTED_RVT_PRT_VERSION}).`);
  }
  return sheets as RvtPrtSheet[];
}

export type PrintOptions = {
  output: string;
  format: "pdf" | "dwfx" | "dxf";
  sheets?: string[];
  /** Seconds before a sheet is drawn again without section linework (rvt-prt --sheet-timeout). */
  sheetTimeout?: number;
  /** Address-space limit in GB for rvt-prt and each worker (rvt-prt --memory-limit). */
  memoryLimitGb?: number;
  jobs?: number;
};

/** Prints sheets (PDF, DWFx) or plan views (DXF) with rvt-prt; returns what rvt-prt reported. */
export function printSheets(tool: RvtPrt, model: string, options: PrintOptions, timeoutMs = 2 * 60 * 60_000): string {
  const args = ["print", model, "-o", options.output, "-f", options.format, "-q"];
  for (const sheet of options.sheets ?? []) args.push("--sheet", sheet);
  if (options.sheetTimeout !== undefined) args.push("--sheet-timeout", String(options.sheetTimeout));
  if (options.memoryLimitGb !== undefined) args.push("--memory-limit", String(options.memoryLimitGb));
  if (options.jobs !== undefined) args.push("-j", String(options.jobs));
  return runOnModel(tool, model, args, timeoutMs);
}

/**
 * rvt-prt's line-by-line comparison of a Revit export (the reference) with
 * rvt-prt's drawing of the same sheet or view, as the JSON it prints.
 */
export function compareDrawings(tool: RvtPrt, reference: string, ours: string, sheets: string[] = [], timeoutMs = 30 * 60_000): unknown {
  const args = ["compare", reference, ours, "--json"];
  for (const sheet of sheets) args.push("--sheet", sheet);
  const run = spawnSync(tool.executable, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs });
  if (run.error || run.status !== 0) throw new RvtPrtError(`rvt-prt compare failed (exit ${run.status}).`, run.stderr ?? "");
  try {
    return JSON.parse(run.stdout);
  } catch {
    throw new RvtPrtError("rvt-prt compare did not print JSON.");
  }
}
