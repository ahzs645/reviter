/**
 * An image imported into the project (an `ImageSymbol` with its `ImageHolder` and raster),
 * as the value of `ALL_MODEL_IMAGE` or `ALL_MODEL_TYPE_IMAGE`.
 *
 * Port of RvtIO `src/RvtIO/Writing/ImportedImageReference.cs` (MIT, copyright (c) 2026
 * mahach666; see THIRD-PARTY-NOTICES.md).
 */

import { RvtWriteRefused } from "../source.ts";
import type { SchemaClass, SchemaField } from "./tf-schema.ts";
import { integer, referenceId } from "./user-parameter-writer.ts";
import { CaptureKind, type Walk, type WideBlockWalker } from "./wide-block-walker.ts";

export const NONE_NAME = "<None>";

export function captureKey(declaring: SchemaClass, field: SchemaField): string | null {
  const d = declaring.name;
  const f = field.name;
  if ((d === "ImageSymbol" && (f === "m_idImageHolder" || f === "m_flags" || f === "m_viewId" || f === "m_ownerSymbolId"
      || f === "m_widthInPixels" || f === "m_heightInPixels"))
    || (d === "ImageHolder" && (f === "m_pRasterImage" || f === "m_idImageSymbol" || f === "m_flags"))
    || (d === "ARasterImage" && (f === "m_compressedImage" || f === "m_width" || f === "m_height"))
    || (d === "Symbol" && f === "m_symbolInfo") || (d === "SymbolInfo" && f === "m_name")) return d + "." + f;
  return null;
}

/** The image element id a value names: a positive element id, or -1 for no image. */
export function readId(value: string): bigint {
  if (value === "-1") return -1n;
  const id = referenceId(value);
  if (id === null) throw new RvtWriteRefused("invalid-parameter-value", "Expected a positive element ID or -1 for no image.");
  return id;
}

/** The name of a verified imported image, `<None>` for -1, or null. */
export function readName(walker: WideBlockWalker, images: ReadonlyMap<bigint, Walk | null>, id: bigint): string | null {
  if (id === -1n) return NONE_NAME;
  const symbol = images.get(id);
  if (!symbol || !symbol.exact || symbol.emptyEntityAt >= 0 || integer(symbol, "m_id") !== id) return null;
  const holderId = integer(symbol, "ImageSymbol.m_idImageHolder");
  if (holderId === null || holderId <= 0n) return null;
  if (integer(symbol, "ImageSymbol.m_flags") !== 0n || integer(symbol, "ImageSymbol.m_viewId") !== -1n
    || integer(symbol, "ImageSymbol.m_ownerSymbolId") !== -1n) return null;
  const width = integer(symbol, "ImageSymbol.m_widthInPixels");
  if (width === null || width <= 0n) return null;
  const height = integer(symbol, "ImageSymbol.m_heightInPixels");
  if (height === null || height <= 0n) return null;
  const holder = images.get(holderId);
  if (!holder || !holder.exact || holder.emptyEntityAt >= 0 || integer(holder, "m_id") !== holderId) return null;
  if (integer(holder, "ImageHolder.m_idImageSymbol") !== id || integer(holder, "ImageHolder.m_flags") !== 0n) return null;
  const raster = pointerSlot(walker, holder, "ImageHolder.m_pRasterImage", "ARasterImage");
  if (raster === null) return null;
  if (integer(holder, "ARasterImage.m_width", raster) !== width || integer(holder, "ARasterImage.m_height", raster) !== height) return null;
  const compressed = integer(holder, "ARasterImage.m_compressedImage#", raster);
  if (compressed === null || compressed <= 0n) return null;
  const info = pointerSlot(walker, symbol, "Symbol.m_symbolInfo", "SymbolInfo");
  if (info === null) return null;
  const names = symbol.captures.filter((c) => c.queueIndex === info && c.key === "SymbolInfo.m_name");
  return names.length === 1 && names[0]!.text !== null && names[0]!.text.length > 0 ? names[0]!.text : null;
}

/** The queue slot of the object a root pointer field holds, when it is of the class `type`. */
export function pointerSlot(walker: WideBlockWalker, walk: Walk, field: string, type: string): number | null {
  const found = walk.captures.filter((c) => c.atRoot && c.key === field && c.kind === CaptureKind.PointerClass);
  if (found.length !== 1) return null;
  const pointer = found[0]!;
  const tag = pointer.integer;
  const slot = pointer.queuePosition;
  if (!(tag > 0n) || !(slot >= 0)) return null;
  return slot < walk.queue.length && BigInt(walk.queue[slot]!) === tag && walker.class(Number(tag))?.name === type ? slot : null;
}
