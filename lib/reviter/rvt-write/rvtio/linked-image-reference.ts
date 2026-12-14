/**
 * An image linked from a file (an `ImageSymbol` whose `ExternalResourceReferenceCell` holds
 * the path), as the value of `ALL_MODEL_IMAGE` or `ALL_MODEL_TYPE_IMAGE`, and the saved path
 * of such a link.
 *
 * Port of RvtIO `src/RvtIO/Writing/LinkedImageReference.cs` (MIT, copyright (c) 2026
 * mahach666; see THIRD-PARTY-NOTICES.md). .NET's `Path` rules are applied as on Linux and
 * macOS, where RvtIO was checked; a Windows drive or UNC path is recognised explicitly.
 */

import { isDotnetWhiteSpace } from "./dotnet-number.ts";
import type { SchemaClass, SchemaField } from "./tf-schema.ts";
import { integer } from "./user-parameter-writer.ts";
import { ALL_ITEMS_KEY_PREFIX, type Walk, type WideBlockWalker } from "./wide-block-walker.ts";

/** `LinkedImageReference.Location`. */
export type Location = { readonly path: string; readonly pathType: string };

const TEXT_PAIR = "std::pair< AString, AString >";
const RESOURCE_CELL = "ExternalResourceReferenceCell";

export function captureKey(declaring: SchemaClass, field: SchemaField): string | null {
  const d = declaring.name;
  const f = field.name;
  if ((d === RESOURCE_CELL && (f === "m_externalResourceReferences" || f === "m_externalResourceReferencesExpanded"))
    || (d === "ExternalRefIdMap" && f === "m_refs") || (d === "ExternalResourceRef" && f === "m_referenceInformation")
    || (d === TEXT_PAIR && (f === "first" || f === "second"))) return ALL_ITEMS_KEY_PREFIX + d + "." + f;
  return null;
}

export function isVerifiedTarget(walker: WideBlockWalker, images: ReadonlyMap<bigint, Walk | null>, id: bigint): boolean {
  const symbol = images.get(id);
  if (!symbol || integer(symbol, "m_id") !== id) return false;
  if (integer(symbol, "ImageSymbol.m_viewId") !== -1n || integer(symbol, "ImageSymbol.m_ownerSymbolId") !== -1n) return false;
  const holderId = integer(symbol, "ImageSymbol.m_idImageHolder");
  if (holderId === null || holderId <= 0n) return false;
  const holder = images.get(holderId);
  if (!holder || !holder.exact || holder.emptyEntityAt >= 0) return false;
  return integer(holder, "m_id") === holderId && integer(holder, "ImageHolder.m_idImageSymbol") === id
    && integer(holder, "ImageHolder.m_flags") === 1n && integer(holder, "ImageHolder.m_pRasterImage") === 0n
    && readLocation(walker, symbol) !== null;
}

export function readLocation(walker: WideBlockWalker, symbol: Walk): Location | null {
  if (!symbol.exact || symbol.emptyEntityAt >= 0 || integer(symbol, "ImageSymbol.m_flags") !== 4n) return null;
  const cells = symbol.queue.map((tag, index) => ({ tag, index })).filter((x) => walker.class(x.tag)?.name === RESOURCE_CELL);
  if (cells.length !== 1) return null;
  const slot = cells[0]!.index;

  const prefix = ALL_ITEMS_KEY_PREFIX;
  const references = integer(symbol, prefix + RESOURCE_CELL + ".m_externalResourceReferences#", slot);
  const expanded = integer(symbol, prefix + RESOURCE_CELL + ".m_externalResourceReferencesExpanded#", slot);
  const refs = integer(symbol, prefix + "ExternalRefIdMap.m_refs#", slot);
  const shapeA = references === 1n && expanded === null && refs === null;
  const shapeB = references === 0n && expanded === 1n && refs === 1n;
  if (!shapeA && !shapeB) return null;
  const count = integer(symbol, prefix + "ExternalResourceRef.m_referenceInformation#", slot);
  if (count === null || count <= 0n) return null;

  const fields = symbol.captures.filter((x) => x.queueIndex === slot && x.declaringClass === TEXT_PAIR);
  if (fields.length % 2 !== 0 || BigInt(fields.length / 2) !== count) return null;

  const entries = new Map<string, string>();
  for (let i = 0; i < fields.length; i += 2) {
    const first = fields[i]!;
    const second = fields[i + 1]!;
    if (first.field !== "first" || first.text === null || first.text.length === 0 || second.field !== "second" || second.text === null
      || entries.has(first.text)) return null;
    entries.set(first.text, second.text);
  }
  const path = entries.get("Path");
  if (path === undefined || isNullOrWhiteSpace(path) || path.includes("\0")) return null;
  const pathType = entries.get("PathType");
  if (pathType === undefined) return null;
  if (pathType === "Absolute" && isAbsoluteFilePath(path)) return { path, pathType };
  if ((pathType === "Relative" || pathType === "Relative to Central Model") && !isPathRooted(path)
    && !path.startsWith("\\") && !path.startsWith("/") && !path.includes(":")) return { path, pathType };
  return null;
}

/** `string.IsNullOrWhiteSpace`. */
export function isNullOrWhiteSpace(text: string | null | undefined): boolean {
  if (text === null || text === undefined) return true;
  for (const c of text) if (!isDotnetWhiteSpace(c)) return false;
  return true;
}

/** `Path.IsPathRooted` on Unix: the path starts with '/'. */
export function isPathRooted(path: string): boolean {
  return path.startsWith("/");
}

/** `Path.IsPathFullyQualified` on Unix, plus the Windows forms RvtIO accepts explicitly. */
function isAbsoluteFilePath(path: string): boolean {
  return isPathRooted(path) || path.startsWith("\\\\")
    || (path.length >= 3 && /[A-Za-z]/.test(path[0]!) && path[1] === ":" && (path[2] === "\\" || path[2] === "/"));
}
