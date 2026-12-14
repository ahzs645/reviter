/**
 * The adapter for the current rvt-rs reader (`lib/rvt-rs`, rvt-rs 0.29.0,
 * Apache-2.0; see its NOTICE and provenance.json).
 *
 * Reviter keeps the patched rvt-rs 0.4.0 (`lib/rvt-wasm`) as its standards
 * reader for Revit 2016–2026. The current reader is used only where 0.4.0
 * refuses, on Revit 2027, and only for semantic enrichment: diagnostics and
 * material definitions. Geometry always comes from Reviter's own decoders.
 *
 * rvt-rs declares `deny_unknown_fields` on its options, but through
 * serde-wasm-bindgen a misspelled field (`maxInflatebytes`) is silently
 * ignored and the open runs with the default limit. This adapter therefore
 * checks every option name and value itself before the call.
 */

export const CURRENT_RVT_RS = {
  packageVersion: "0.29.0",
  commit: "4980cbefe7a3bc7ed8bae4dd03c7e6aef3cf3a99",
  target: "wasm32-unknown-unknown",
} as const;

export { currentRvtRsEnriches } from "./reader-support.ts";

/** The export quality modes rvt-rs 0.29 accepts. */
export const RVT_RS_MODES = ["scaffold", "typed-no-geometry", "geometry", "strict"] as const;
export type RvtRsMode = (typeof RVT_RS_MODES)[number];

/** `openRvtBytesWithDiagnosticsModeAndOpenLimits` options, as rvt-rs 0.29 names them. */
export type RvtRsOpenLimits = {
  /** Read streams up to 2 GiB and let them inflate to 4 GiB. */
  largeModel?: boolean;
  /** Cap one stream as stored, in whole bytes. */
  maxStreamBytes?: number;
  /** Cap one gzip member's inflated size, in whole bytes. */
  maxInflateBytes?: number;
  /** Draw bounding-box elements of 2023–2027 files from Revit's saved meshes (default true). */
  savedMeshes?: boolean;
  /** Export this phase: its name, or its ElementId. */
  phase?: string | number;
};

const OPTION_CHECKS: Record<keyof RvtRsOpenLimits, (value: unknown) => string | null> = {
  largeModel: (value) => (typeof value === "boolean" ? null : "must be true or false"),
  savedMeshes: (value) => (typeof value === "boolean" ? null : "must be true or false"),
  maxStreamBytes: wholeBytes,
  maxInflateBytes: wholeBytes,
  phase: (value) =>
    (typeof value === "string" && value.length > 0) || (typeof value === "number" && Number.isSafeInteger(value))
      ? null
      : "must be a phase name or a whole-number ElementId",
};

function wholeBytes(value: unknown): string | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? null : "must be a whole, non-negative number of bytes";
}

export class RvtRsOptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RvtRsOptionError";
  }
}

/**
 * The options checked as rvt-rs documents them: every name known, every
 * value of its type. Throws {@link RvtRsOptionError} naming the problem; an
 * unknown name lists the known ones.
 */
export function validateRvtRsOpenLimits(options: unknown): RvtRsOpenLimits {
  if (options === undefined || options === null) return {};
  if (typeof options !== "object" || Array.isArray(options) || Object.getPrototypeOf(options) !== Object.prototype) {
    throw new RvtRsOptionError("rvt-rs options must be a plain object.");
  }
  const checked: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(options)) {
    const check = OPTION_CHECKS[name as keyof RvtRsOpenLimits];
    if (!check) {
      throw new RvtRsOptionError(`Unknown rvt-rs option "${name}"; the options are ${Object.keys(OPTION_CHECKS).join(", ")}.`);
    }
    if (value === undefined) continue;
    const problem = check(value);
    if (problem) throw new RvtRsOptionError(`rvt-rs option ${name} ${problem}.`);
    checked[name] = value;
  }
  return checked as RvtRsOpenLimits;
}

export type CurrentRvtRsModule = {
  default: (input?: unknown) => Promise<unknown>;
  quickSummary: (bytes: Uint8Array) => { version?: number; class_name_count?: number; partatom?: unknown };
  openRvtBytesWithDiagnosticsModeAndOpenLimits: (
    bytes: Uint8Array,
    mode: string,
    limits: RvtRsOpenLimits | null,
    progress?: ((stage: string, done: number, total: number | null) => void) | null,
  ) => {
    diagnostics?: Record<string, unknown>;
    model?: { [key: string]: unknown; materials?: Array<{ name?: string; color_packed?: number | null; transparency?: number | null }> };
    phases?: Array<{ id: number; name?: string }>;
  };
};

export type CurrentRvtRsLoader = () => Promise<CurrentRvtRsModule>;

/**
 * Loads `lib/rvt-rs`. Its WebAssembly is named like the 0.4.0 reader's, so it
 * is fetched from `rvt-rs/rvt_bg.wasm` beside `lib/reviter` (in development) or
 * beside the bundle's assets folder (in the Pages build), never from the
 * directory both bundled glue files share.
 */
export const loadCurrentRvtRs: CurrentRvtRsLoader = async () => {
  const reader = (await import("../rvt-rs/rvt.js")) as unknown as CurrentRvtRsModule;
  const wasm = new URL("../rvt-rs/rvt_bg.wasm", import.meta.url);
  return { ...reader, default: (input?: unknown) => reader.default(input ?? { module_or_path: wasm }) };
};

/** Opens a model with the current reader after checking the mode and every option. */
export function openWithCurrentRvtRs(
  module: CurrentRvtRsModule,
  bytes: Uint8Array,
  mode: RvtRsMode,
  options?: RvtRsOpenLimits,
  progress?: (stage: string, done: number, total: number | null) => void,
) {
  if (!(RVT_RS_MODES as readonly string[]).includes(mode)) {
    throw new RvtRsOptionError(`Unknown rvt-rs mode "${String(mode)}"; the modes are ${RVT_RS_MODES.join(", ")}.`);
  }
  return module.openRvtBytesWithDiagnosticsModeAndOpenLimits(bytes, mode, validateRvtRsOpenLimits(options), progress ?? null);
}
