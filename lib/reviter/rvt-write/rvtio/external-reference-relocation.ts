/**
 * Saving a copy into another folder must not change where the model's relative external
 * references (linked images, Revit links, point clouds, other linked files) resolve.
 *
 * Port of RvtIO `src/RvtIO/Writing/RvtWriter.cs` (`ValidateExternalReferenceRelocation`,
 * `CheckRelativeReferenceTarget`, `TryParseTransmissionReferences`, `SameDirectory`,
 * `IsRootedOrUriLikePath` and the image-link part of `InspectRoot`) and of
 * `src/RvtIO/Internal/FileIdentity.cs` (MIT, copyright (c) 2026 mahach666; see
 * THIRD-PARTY-NOTICES.md).
 *
 * Paths follow .NET on Linux: '/' separates, a path is rooted when it starts with '/', and
 * names compare ordinally. Whether two paths are the same file is asked of `sameFile`; the
 * default compares the normalized paths, and a caller with a file system passes one that
 * resolves links (RvtIO's `FileIdentity.SameFile`).
 */

import { RvtWriteRefused } from "../source.ts";
import { dotnetTrim } from "./dotnet-number.ts";
import * as ImportedImageReference from "./imported-image-reference.ts";
import * as LinkedImageReference from "./linked-image-reference.ts";
import type { SchemaDocument } from "./tf-schema.ts";
import { integer } from "./user-parameter-writer.ts";
import { WideBlockWalker } from "./wide-block-walker.ts";

/** What the source inspection found that a relocation must check. */
export type RelocationInspection = {
  /** A `PointCloudType` record in the project's partitions. */
  readonly hasPartitionPointClouds: boolean;
  /** Each linked `ImageSymbol` (flags not 0), with its saved location when it could be read. */
  readonly imageLinks: readonly ImageLink[];
  /** The owners of `RvtLinkSymbol` records in the project's partitions. */
  readonly partitionRevitLinkIds: ReadonlySet<bigint>;
  /** The `TransmissionData` stream, or null when the file has none. */
  readonly transmissionData: Uint8Array | null;
};

export type ImageLink = { readonly id: bigint; readonly location: LinkedImageReference.Location | null };

export type SameFile = (first: string, second: string) => boolean;

/** The walker `InspectRoot` uses for image symbols. */
export function imageLinkWalker(schema: SchemaDocument): WideBlockWalker {
  return new WideBlockWalker(schema, (declaring, field) =>
    ImportedImageReference.captureKey(declaring, field) ?? LinkedImageReference.captureKey(declaring, field), []);
}

/**
 * The image-link inspection of one channel 102, block 0 record (of at least two bytes) of a
 * partition: null when it is no linked image symbol, otherwise its id and saved location.
 */
export function inspectImageLink(walker: WideBlockWalker, imageTag: number, owner: bigint, body: Uint8Array): ImageLink | null {
  if ((body[0]! | (body[1]! << 8)) !== imageTag) return null;
  let image = walker.run(body, 0, body.length, imageTag, { rootOnly: true });
  if (image.rootRead && integer(image, "ImageSymbol.m_flags") === 0n) return null;
  image = walker.run(body, 0, body.length, imageTag);
  return { id: owner, location: LinkedImageReference.readLocation(walker, image) };
}

/**
 * `RvtWriter.ValidateExternalReferenceRelocation`: refuses an output whose folder would change
 * what a relative external reference resolves to, or whose references cannot be verified.
 */
export function validateExternalReferenceRelocation(inspection: RelocationInspection, fullSource: string, fullOutput: string,
  sameFile: SameFile = samePath): void {
  const sourceDir = directoryName(fullSource);
  const outputDir = directoryName(fullOutput);
  const same = sameDirectory(sourceDir, outputDir, sameFile);

  if (inspection.hasPartitionPointClouds && !same) {
    throw new RvtWriteRefused("relative-reference-relocation",
      "Saving to a different directory cannot verify external file paths of PointCloudType records, which are not listed in TransmissionData.");
  }

  for (const { id, location } of inspection.imageLinks) {
    if (location === null) throw new RvtWriteRefused("relative-reference-relocation", `The external path of image ${id} could not be verified.`);
    checkRelativeReferenceTarget(location.path, location.pathType, null, String(id), sourceDir, outputDir, same, sameFile);
  }

  if (inspection.transmissionData === null) {
    if (inspection.partitionRevitLinkIds.size > 0 && !same) {
      throw new RvtWriteRefused("missing-metadata",
        "TransmissionData is missing while RvtLinkSymbol records exist in Partitions/, so external reference preservation across directories cannot be verified.");
    }
    return;
  }

  const references = tryParseTransmissionReferences(inspection.transmissionData);
  if (references === null) {
    if (!same) {
      throw new RvtWriteRefused("unreadable-transmission-data",
        "TransmissionData cannot be parsed cleanly, so relative external reference targets cannot be verified when changing directories.");
    }
    return;
  }

  if (!same) {
    // every RvtLinkSymbol needs its own reference entry with a saved path and path type: without them the target of the link
    // cannot be checked (Revit writes both for a link)
    const usableIds = new Set<bigint>();
    const unusableIds = new Set<bigint>();
    for (const entry of references) {
      const id = parseULongNone(entry.elementId === null ? null : dotnetTrim(entry.elementId));
      if (id === null) continue;
      const usable = !LinkedImageReference.isNullOrWhiteSpace(entry.lastSavedPath)
        && !LinkedImageReference.isNullOrWhiteSpace(entry.lastSavedPathType);
      (usable ? usableIds : unusableIds).add(id);
    }
    const unverifiedIds = [...inspection.partitionRevitLinkIds]
      .filter((id) => !usableIds.has(id) || unusableIds.has(id))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (unverifiedIds.length > 0) {
      throw new RvtWriteRefused("missing-metadata",
        `TransmissionData lists no external reference with a saved path and path type for RvtLinkSymbol element(s) ${unverifiedIds.join(", ")} in Partitions/, so their link targets cannot be verified across directories.`);
    }
  }

  for (const entry of references) {
    checkRelativeReferenceTarget(entry.lastSavedPath, entry.lastSavedPathType, entry.lastSavedLoadState, entry.elementId,
      sourceDir, outputDir, same, sameFile);
    if (entry.desiredPath !== null || entry.desiredPathType !== null) {
      checkRelativeReferenceTarget(entry.desiredPath, entry.desiredPathType, entry.desiredLoadState, entry.elementId,
        sourceDir, outputDir, same, sameFile);
    }
  }
}

function checkRelativeReferenceTarget(rawPath: string | null, pathType: string | null, loadState: string | null, elementId: string | null,
  sourceDir: string, outputDir: string, sameDirectory: boolean, sameFile: SameFile): void {
  if (loadState !== null && dotnetTrim(loadState).toLowerCase() === "imported") return;

  const trimmedType = pathType === null ? null : dotnetTrim(pathType);
  const elementSuffix = LinkedImageReference.isNullOrWhiteSpace(elementId) ? "" : ` (element ${dotnetTrim(elementId!)})`;
  const type = trimmedType?.toLowerCase() ?? null;
  // Revit 2022 writes "Relative to Central Model" for a link whose Revit API path type is Relative
  const isExplicitRelative = type === "relative" || type === "relative to central model";
  const isExplicitNonRelative = type === "absolute" || type === "server" || type === "content" || type === "library";

  if (trimmedType !== null && trimmedType !== "" && !isExplicitRelative && !isExplicitNonRelative) {
    if (sameDirectory) return;
    throw new RvtWriteRefused("relative-reference-relocation",
      `Saving to a different directory cannot verify external reference${elementSuffix} with the unrecognised path type '${trimmedType}'.`);
  }

  const isImplicitRelative = (trimmedType === null || trimmedType === "")
    && !LinkedImageReference.isNullOrWhiteSpace(rawPath) && !isRootedOrUriLikePath(rawPath!);

  if (!isExplicitRelative && !isImplicitRelative) return;

  if (LinkedImageReference.isNullOrWhiteSpace(rawPath)) {
    if (!sameDirectory) {
      throw new RvtWriteRefused("relative-reference-relocation",
        `Saving to a different directory cannot preserve relative external reference${elementSuffix} because its relative path is empty.`);
    }
    return;
  }

  const trimmedPath = dotnetTrim(rawPath!);
  const normalizedRel = trimmedPath.replaceAll("\\", "/");
  if (normalizedRel.includes("\0")) {
    // Path.GetFullPath rejects an embedded NUL with an ArgumentException.
    if (sameDirectory) return;
    throw new RvtWriteRefused("relative-reference-relocation",
      `Saving to a different directory cannot resolve relative external reference '${trimmedPath}'${elementSuffix}.`);
  }
  const sourceTarget = getFullPath(combine(sourceDir, normalizedRel));
  const outputTarget = getFullPath(combine(outputDir, normalizedRel));
  if (!sameFile(sourceTarget, outputTarget)) {
    throw new RvtWriteRefused("relative-reference-relocation",
      `Saving to a different directory changes the resolved target of relative external reference '${trimmedPath}'${elementSuffix}; relative external references cannot be rewritten losslessly.`);
  }
}

/** `RvtWriter.SameDirectory`. */
export function sameDirectory(sourceDir: string, outputDir: string, sameFile: SameFile = samePath): boolean {
  if (sourceDir === "" || outputDir === "") return false;
  const trimmedSource = trimEndingDirectorySeparator(getFullPath(sourceDir));
  const trimmedOutput = trimEndingDirectorySeparator(getFullPath(outputDir));
  return trimmedSource === trimmedOutput && sameFile(trimmedSource, trimmedOutput);
}

function isRootedOrUriLikePath(rawPath: string): boolean {
  const trimmed = dotnetTrim(rawPath);
  if (trimmed.startsWith("/")) return true;
  if (trimmed.length >= 3 && /[A-Za-z]/.test(trimmed[0]!) && trimmed[1] === ":" && (trimmed[2] === "\\" || trimmed[2] === "/")) return true;
  return trimmed.startsWith("\\\\") || trimmed.startsWith("//") || trimmed.includes("://");
}

// ---------------------------------------------------------------------------------------------
// Paths (System.IO.Path on Unix)

/** Default `sameFile`: the two full paths are equal. */
export function samePath(first: string, second: string): boolean {
  return getFullPath(first) === getFullPath(second);
}

/** `Path.GetDirectoryName` of a full Unix path ("" for the root or a bare name). */
export function directoryName(path: string): string {
  const at = path.lastIndexOf("/");
  if (at < 0) return "";
  if (at === 0) return path.length > 1 ? "/" : "";
  let end = at;
  while (end > 0 && path[end - 1] === "/") end -= 1;
  return end === 0 ? "/" : path.slice(0, end);
}

function combine(directory: string, path: string): string {
  if (path.startsWith("/")) return path;
  if (directory === "") return path;
  return directory.endsWith("/") ? directory + path : directory + "/" + path;
}

/** `Path.GetFullPath` of a rooted Unix path: "." and ".." resolved, separators collapsed. */
export function getFullPath(path: string): string {
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  const trailing = path.length > 1 && path.endsWith("/") && parts.length > 0;
  return "/" + parts.join("/") + (trailing ? "/" : "");
}

function trimEndingDirectorySeparator(path: string): string {
  return path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
}


/** `ulong.TryParse(text, NumberStyles.None, InvariantCulture)`. */
function parseULongNone(text: string | null): bigint | null {
  if (text === null || !/^[0-9]+$/.test(text)) return null;
  const value = BigInt(text);
  return value <= 0xffffffffffffffffn ? value : null;
}

// ---------------------------------------------------------------------------------------------
// TransmissionData

type TransmissionRefEntry = {
  elementId: string | null;
  lastSavedPath: string | null;
  lastSavedPathType: string | null;
  lastSavedLoadState: string | null;
  desiredPath: string | null;
  desiredPathType: string | null;
  desiredLoadState: string | null;
};

/** `RvtWriter.TryParseTransmissionReferences`: null when the stream is not a clean TransmissionData document. */
export function tryParseTransmissionReferences(data: Uint8Array): TransmissionRefEntry[] | null {
  if (data.length < 4) return null;
  const charCount = new DataView(data.buffer, data.byteOffset, data.byteLength).getInt32(0, true);
  if (charCount <= 0 || 4 + charCount * 2 > data.length) return null;
  const xml = new TextDecoder("utf-16le").decode(data.subarray(4, 4 + charCount * 2));
  const root = parseXml(xml);
  if (root === null || root.name !== "TransmissionData") return null;

  const references: TransmissionRefEntry[] = [];
  for (const node of root.children) {
    if (typeof node === "string" || node.name !== "ExternalFileReference") continue;
    const entry: TransmissionRefEntry = {
      elementId: null, lastSavedPath: null, lastSavedPathType: null, lastSavedLoadState: null,
      desiredPath: null, desiredPathType: null, desiredLoadState: null,
    };
    for (const child of node.children) {
      if (typeof child === "string") continue;
      const text = innerText(child);
      switch (child.name) {
        case "ElementId": entry.elementId = text; break;
        case "LastSavedPath": entry.lastSavedPath = text; break;
        case "LastSavedPathType": entry.lastSavedPathType = text; break;
        case "LastSavedLoadState": entry.lastSavedLoadState = text; break;
        case "DesiredPath": entry.desiredPath = text; break;
        case "DesiredPathType": entry.desiredPathType = text; break;
        case "DesiredLoadState": entry.desiredLoadState = text; break;
      }
    }
    references.push(entry);
  }
  return references;
}

type XmlElement = { name: string; children: (XmlElement | string)[] };

function innerText(element: XmlElement): string {
  return element.children.map((child) => (typeof child === "string" ? child : innerText(child))).join("");
}

const NAME = /^[A-Za-z_:À-￿][-A-Za-z0-9_:.·À-￿]*/;

/**
 * A strict reader of the XML Revit writes: one root element, matched tags, attributes,
 * character and the five predefined entity references, comments, processing instructions
 * and CDATA. A document type declaration is refused, as `DtdProcessing.Prohibit` does.
 * Null for anything that is not well formed.
 */
function parseXml(text: string): XmlElement | null {
  let at = 0;
  const fail = (): null => null;
  const skipMisc = (): boolean => {
    for (;;) {
      while (at < text.length && /[\t\n\r ]/.test(text[at]!)) at += 1;
      if (text.startsWith("<!--", at)) {
        const end = text.indexOf("-->", at + 4);
        if (end < 0 || text.slice(at + 4, end).includes("--")) return false;
        at = end + 3;
      } else if (text.startsWith("<?", at)) {
        const end = text.indexOf("?>", at + 2);
        if (end < 0) return false;
        at = end + 2;
      } else return true;
    }
  };
  const decode = (raw: string): string | null => {
    let out = "";
    let i = 0;
    while (i < raw.length) {
      const c = raw[i]!;
      if (c === "<") return null;
      if (c !== "&") {
        out += c;
        i += 1;
        continue;
      }
      const end = raw.indexOf(";", i);
      if (end < 0) return null;
      const ref = raw.slice(i + 1, end);
      if (ref === "lt") out += "<";
      else if (ref === "gt") out += ">";
      else if (ref === "amp") out += "&";
      else if (ref === "quot") out += "\"";
      else if (ref === "apos") out += "'";
      else if (/^#[0-9]+$/.test(ref) || /^#x[0-9A-Fa-f]+$/.test(ref)) {
        const code = ref[1] === "x" ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
        if (!(code === 0x9 || code === 0xa || code === 0xd || (code >= 0x20 && code <= 0xd7ff) || (code >= 0xe000 && code <= 0xfffd)
          || (code >= 0x10000 && code <= 0x10ffff))) return null;
        out += String.fromCodePoint(code);
      } else return null;
      i = end + 1;
    }
    return out;
  };
  const element = (): XmlElement | null => {
    if (text[at] !== "<") return fail();
    at += 1;
    const name = NAME.exec(text.slice(at, at + 256))?.[0];
    if (!name) return fail();
    at += name.length;
    const seen = new Set<string>();
    for (;;) {
      const space = /^[\t\n\r ]*/.exec(text.slice(at, at + 64))![0].length;
      at += space;
      if (text.startsWith("/>", at)) {
        at += 2;
        return { name, children: [] };
      }
      if (text[at] === ">") {
        at += 1;
        break;
      }
      if (space === 0) return fail();
      const attribute = NAME.exec(text.slice(at, at + 256))?.[0];
      if (!attribute || seen.has(attribute)) return fail();
      seen.add(attribute);
      at += attribute.length;
      const eq = /^[\t\n\r ]*=[\t\n\r ]*/.exec(text.slice(at, at + 64));
      if (!eq) return fail();
      at += eq[0].length;
      const quote = text[at];
      if (quote !== "\"" && quote !== "'") return fail();
      const end = text.indexOf(quote, at + 1);
      if (end < 0 || decode(text.slice(at + 1, end)) === null) return fail();
      at = end + 1;
    }
    const children: (XmlElement | string)[] = [];
    for (;;) {
      if (at >= text.length) return fail();
      if (text.startsWith("</", at)) {
        at += 2;
        if (!text.startsWith(name, at)) return fail();
        at += name.length;
        while (at < text.length && /[\t\n\r ]/.test(text[at]!)) at += 1;
        if (text[at] !== ">") return fail();
        at += 1;
        return { name, children };
      }
      if (text.startsWith("<!--", at)) {
        const end = text.indexOf("-->", at + 4);
        if (end < 0 || text.slice(at + 4, end).includes("--")) return fail();
        at = end + 3;
      } else if (text.startsWith("<![CDATA[", at)) {
        const end = text.indexOf("]]>", at + 9);
        if (end < 0) return fail();
        children.push(text.slice(at + 9, end));
        at = end + 3;
      } else if (text.startsWith("<?", at)) {
        const end = text.indexOf("?>", at + 2);
        if (end < 0) return fail();
        at = end + 2;
      } else if (text[at] === "<") {
        const child = element();
        if (child === null) return fail();
        children.push(child);
      } else {
        const end = text.indexOf("<", at);
        if (end < 0) return fail();
        const raw = text.slice(at, end);
        if (raw.includes("]]>")) return fail();
        const decoded = decode(raw);
        if (decoded === null) return fail();
        children.push(decoded.replace(/\r\n?/g, "\n"));
        at = end;
      }
    }
  };

  if (text.charCodeAt(0) === 0xfeff) at = 1;
  if (!skipMisc()) return null;
  if (text.startsWith("<!DOCTYPE", at)) return null;
  const root = element();
  if (root === null) return null;
  if (!skipMisc() || at !== text.length) return null;
  return root;
}

export const testing = { parseXml, getFullPath, directoryName };
