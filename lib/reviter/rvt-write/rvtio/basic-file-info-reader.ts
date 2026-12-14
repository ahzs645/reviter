/**
 * BasicFileInfo fields as RvtIO's writer reads them (port of RvtIO `Parsing/BasicFileInfoReader.cs`).
 *
 * The writer decides write eligibility (worksharing, cloud hosting, saving release, file kind) from these fields, so it
 * parses BasicFileInfo exactly as RvtIO does rather than through Reviter's `basic-file-info.ts`, which reads the same
 * stream for display and leaves some fields (such as `Worksharing` in some family files) unread.
 */
import { dotnetTrim } from "./dotnet-number.ts";
import type { RvtRoot } from "./root.ts";

const CLOUD_MODEL_KEY = "IsSingleUserCloudModel";

const utf16 = new TextDecoder("utf-16le");
const decodeUnicode = (data: Uint8Array, start: number, length: number): string => utf16.decode(data.subarray(start, start + length));
const isDigit = (c: string): boolean => /^\p{Nd}$/u.test(c);
const isLetter = (c: string): boolean => /^\p{L}$/u.test(c);
const isControl = (code: number): boolean => code < 0x20 || (code >= 0x7f && code <= 0x9f);
const isSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdfff;
const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;
const int32 = (data: Uint8Array, at: number): number => (data[at]! | (data[at + 1]! << 8) | (data[at + 2]! << 16) | (data[at + 3]! << 24));
const tryAdd = (map: Map<string, string>, key: string, value: string): void => {
  if (!map.has(key)) map.set(key, value);
};

export function read(root: RvtRoot): Map<string, string> {
  const data = root.tryOpenStream("BasicFileInfo");
  return data === null ? new Map() : parse(data);
}

export function parse(data: Uint8Array): Map<string, string> {
  const result = new Map<string, string>();
  if (data.length < 12) return result;

  const version = int32(data, 0);
  result.set("StreamVersion", String(version));
  for (let pos = 4; pos + 4 <= data.length;) {
    const charCount = int32(data, pos);
    if (charCount > 0 && charCount < 2000 && pos + 4 + charCount * 2 <= data.length
      && data[pos + 5] === 0 && data[pos + 4]! >= 0x20) {
      const val = decodeUnicode(data, pos + 4, charCount * 2);
      if (val.includes(":\\") || val.includes(":/") || val.startsWith("\\\\")) tryAdd(result, "LastSavePath", val);
      else if (val.length === 4 && [...val].length === 4 && [...val].every(isDigit)) tryAdd(result, "RevitVersion", val);
      else if (val.length > 8 && (val.includes("(x64)") || val.includes("(x86)"))) tryAdd(result, "Build", val);
      pos += 4 + charCount * 2;
    } else {
      pos++;
    }
  }
  for (let parity = 0; parity < 2; parity++) {
    let runStart = -1;
    for (let i = parity; i < data.length - 1; i += 2) {
      const ch = data[i]! | (data[i + 1]! << 8);
      if (isHighSurrogate(ch) && i + 3 < data.length && isLowSurrogate(data[i + 2]! | (data[i + 3]! << 8))) {
        if (runStart < 0) runStart = i;
        i += 2;
        continue;
      }
      // BasicFileInfo separates some UTF-16 fields with the single-byte sequence CR LF.
      const isText = ch === 0x09 || ch === 0x0d || ch === 0x0a
        || (ch >= 0x20 && ch < 0xfffe && ch !== 0x0a0d && !isControl(ch) && !isSurrogate(ch));
      if (isText) {
        if (runStart < 0) runStart = i;
      } else {
        if (runStart >= 0 && i - runStart >= 8) parseTextRun(data, runStart, i, result);
        runStart = -1;
      }
    }
    if (runStart >= 0 && data.length - 1 - runStart >= 8) parseTextRun(data, runStart, data.length - ((data.length - runStart) & 1), result);
  }
  readCloudModel(data, result);
  const labelledBuild = result.get("Revit Build");
  if (labelledBuild !== undefined) tryAdd(result, "Build", labelledBuild);
  const labelledPath = result.get("Last Save Path");
  if (labelledPath !== undefined) tryAdd(result, "LastSavePath", labelledPath);
  const format = result.get("Format");
  if (format !== undefined && format.length === 4 && [...format].every(isDigit)) result.set("RevitVersion", format);
  if (!result.has("RevitVersion")) {
    const release = releaseOfBuild(result);
    if (release !== null) result.set("RevitVersion", release);
  }
  return result;
}

function parseTextRun(data: Uint8Array, runStart: number, runEnd: number, result: Map<string, string>): void {
  const run = decodeUnicode(data, runStart, runEnd - runStart);
  let anyKv = false;
  for (const lineRaw of run.split(/[\r\n]/)) {
    const line = dotnetTrim(lineRaw);
    let ci = line.indexOf(":\t");
    if (ci < 0) ci = line.indexOf(": ");
    if (ci > 0 && ci < 60) {
      const key = dotnetTrim(line.slice(0, ci));
      const val = dotnetTrim(line.slice(ci + 2));
      if (isValidFieldKey(key) && val.length > 0) {
        if (key === CLOUD_MODEL_KEY && val !== "True" && val !== "False") continue;
        tryAdd(result, key, val);
        anyKv = true;
      }
    }
  }
  if (!anyKv && run.includes("Revit") && [...run].every((c) => c.charCodeAt(0) < 0x80) && !result.has("FullBuild")) {
    result.set("FullBuild", dotnetTrim(run));
  }
}

function isValidFieldKey(key: string): boolean {
  if (key.length === 0) return false;
  let hasLetter = false;
  for (const c of key) {
    const code = c.charCodeAt(0);
    if (code > 0x7e || code < 0x20) return false;
    if (isLetter(c)) { hasLetter = true; continue; }
    if (isDigit(c) || c === " " || c === "'" || c === "." || c === "_" || c === "(" || c === ")" || c === "-") continue;
    return false;
  }
  return hasLetter;
}

function indexOf(data: Uint8Array, needle: Uint8Array, from = 0): number {
  outer: for (let i = from; i + needle.length <= data.length; i++) {
    for (let j = 0; j < needle.length; j++) if (data[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

const unicodeBytes = (text: string): Uint8Array => {
  const bytes = new Uint8Array(text.length * 2);
  for (let i = 0; i < text.length; i++) { bytes[2 * i] = text.charCodeAt(i) & 0xff; bytes[2 * i + 1] = text.charCodeAt(i) >> 8; }
  return bytes;
};
const asciiBytes = (text: string): Uint8Array => Uint8Array.from(text, (c) => c.charCodeAt(0));
const startsWith = (data: Uint8Array, at: number, prefix: Uint8Array): boolean => {
  if (at + prefix.length > data.length) return false;
  for (let i = 0; i < prefix.length; i++) if (data[at + i] !== prefix[i]) return false;
  return true;
};

function readCloudModel(data: Uint8Array, result: Map<string, string>): void {
  const key = unicodeBytes(CLOUD_MODEL_KEY + ": ");
  const at = indexOf(data, key);
  if (at < 0) return;
  const value = at + key.length;
  const remaining = data.length - value;
  for (const text of ["True", "False"]) {
    if (startsWith(data, value, asciiBytes(text + "\0")) || (startsWith(data, value, unicodeBytes(text))
      && remaining >= 2 * text.length + 2 && (data[value + 2 * text.length] === 0x0d || data[value + 2 * text.length] === 0x0a))) {
      result.set(CLOUD_MODEL_KEY, text);
    }
  }
}

const YEAR_BEFORE_BUILD = /(?<!\p{Nd})((?:200[89]|20[1-3]\p{Nd}))(?!\p{Nd})\s*\(Build:/u;

function releaseOfBuild(fields: Map<string, string>): string | null {
  for (const key of ["Build", "Revit Build", "FullBuild"]) {
    const text = fields.get(key);
    if (text === undefined) continue;
    const written = YEAR_BEFORE_BUILD.exec(text);
    if (written !== null) return written[1]!;
  }
  return null;
}
