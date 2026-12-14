/**
 * The type table of the record of a family (class FamilyTypeTable), for the reader and the writer.
 *
 * Port of RvtIO `src/RvtIO/Families/FamilyTypeTable.cs` (MIT, copyright (c) 2026 mahach666; see
 * THIRD-PARTY-NOTICES.md).
 */

import { readStoreCaptures, type FamilyStore } from "./loaded-family-parameter-writer.ts";
import { unverified } from "./parameter-writer.ts";
import { integer } from "./user-parameter-writer.ts";
import type { Walk, WideBlockWalker } from "./wide-block-walker.ts";

export type StoredType = { readonly name: string; readonly values: FamilyStore };

/**
 * The types in stored order and the index of the current one; a family that stores no types has none and the
 * index -1. Throws `unverified-parameter-storage` for a table that is not read exactly.
 */
export function read(walker: WideBlockWalker, family: Walk): { types: StoredType[]; current: number } {
  const tag = integer(family, "FamilyBase.m_pFamilyTypes");
  const slots = tag === null ? [] : family.queue.map((cls, index) => ({ cls, index })).filter((p) => BigInt(p.cls) === tag);
  if (!family.exact || tag === null || walker.class(Number(tag))?.name !== "FamilyTypeTable" || slots.length !== 1) {
    throw unverified("The family type table could not be read exactly.");
  }
  const slot = slots[0]!.index;
  const fields = family.captures.filter((c) => c.queueIndex === slot);
  const names = fields.map((capture, index) => ({ capture, index })).filter((p) => p.capture.key === "FamilyTypePair.name");
  const current = integer(family, "FamilyTypeTable.m_idx", slot);
  if (integer(family, "FamilyTypeTable.m_pairs#", slot) !== BigInt(names.length)
    || current === null
    || (names.length === 0 ? current !== -1n : current < 0n || current >= BigInt(names.length))
    || names.some((p) => p.capture.text === null)
    || new Set(names.map((p) => p.capture.text)).size !== names.length) {
    throw unverified("The family type names or current type could not be verified.");
  }
  const types: StoredType[] = [];
  for (let i = 0; i < names.length; i += 1) {
    const end = i + 1 === names.length ? fields.length : names[i + 1]!.index;
    types.push({ name: names[i]!.capture.text!, values: readStoreCaptures(fields.slice(names[i]!.index + 1, end)) });
  }
  return { types, current: Number(current) };
}
