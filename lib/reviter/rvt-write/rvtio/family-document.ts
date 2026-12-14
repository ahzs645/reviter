/**
 * What makes a file a family document: the family its document header names as the owner of the document.
 *
 * Port of RvtIO `src/RvtIO/Families/FamilyDocument.cs` (MIT, copyright (c) 2026 mahach666; see
 * THIRD-PARTY-NOTICES.md). `OwnerId` catches only the refusals and range errors this port raises for damaged input.
 */

import { RvtWriteRefused } from "../source.ts";
import { readPagedGzipStream } from "./paged-gzip-stream.ts";
import type { RvtRoot } from "./root.ts";
import { FormatsSchema, readTfSchema } from "./tf-schema.ts";
import { integer } from "./user-parameter-writer.ts";
import { WideBlockWalker, type Walk } from "./wide-block-walker.ts";

const OWNER_FIELDS = ["m_ownerFamilyId", "m_ownerFamilyContainingGroupId"];

/**
 * The id of the owner family of a family document; null for a project, for a family inside a group and for a header
 * that cannot be read exactly.
 */
export function ownerId(root: RvtRoot): bigint | null {
  try {
    const schema = readTfSchema(root);
    if (!schema) return null;
    const walker = new WideBlockWalker(schema,
      (declaring, field) => declaring.name === "ADocument" && OWNER_FIELDS.includes(field.name) ? "ADocument." + field.name : null,
      ["ForgeTypeId", "FormatOptions", "AUnits"]);
    const latest = readPagedGzipStream(root, "Global", "Latest");
    const walk = latest ? header(latest, new FormatsSchema(schema), walker) : null;
    return walk ? ownerOf(walk) : null;
  } catch (error) {
    // A damaged stream does not make the file a family document; the read of its elements reports the damage.
    if (error instanceof RvtWriteRefused || error instanceof RangeError) return null;
    throw error;
  }
}

/**
 * The root object of `latest`, the bytes of Global/Latest, walked alone; null when they do not start with the
 * document.
 */
export function header(latest: Uint8Array, formats: FormatsSchema, walker: WideBlockWalker): Walk | null {
  if (latest.length < 2) return null;
  const tag = latest[0]! | (latest[1]! << 8);
  return tag === formats.idOf("ADocument") ? walker.run(latest, 0, latest.length, tag, { rootOnly: true }) : null;
}

/** The owner family the walked header names, outside any group; the walker must capture both owner fields. */
export function ownerOf(walk: Walk): bigint | null {
  const id = integer(walk, "ADocument.m_ownerFamilyId");
  return walk.rootRead && id !== null && id > 0n && integer(walk, "ADocument.m_ownerFamilyContainingGroupId") === -1n ? id : null;
}
