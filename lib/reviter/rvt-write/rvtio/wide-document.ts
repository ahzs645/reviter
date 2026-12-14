/**
 * The document level facts of a file with 64-bit ids that the number formatting needs, read with the schema-driven
 * walk: Global/Latest is an ADocument whose queued objects are walked like an element block. It names the units
 * element (UnitsTracking.m_unitsElemId) and holds the two persisted schema maps of the unique ESSchemaStorage.
 *
 * Port of `WideDocument.Read` from RvtIO `src/RvtIO/Parsing/WideDocument.cs` (MIT, copyright (c) 2026 mahach666; see
 * THIRD-PARTY-NOTICES.md). `UnitOptions` is ported in parameter-measurement.ts; the other readers are not ported.
 */

import type { SchemaDocument } from "./tf-schema.ts";
import { WideBlockWalker, type RecordValues, type Walk } from "./wide-block-walker.ts";

export type SchemaEntry = { key: string; value: string };
/** The schema maps are null in the layout that does not persist them (Revit 2020 and older). */
export type Result = { unitsElemId: bigint; units: SchemaEntry[] | null; parameters: SchemaEntry[] | null };

/**
 * The units element id and the persisted schema maps of a decoded Global/Latest stream; null when the stream is not
 * an ADocument, the walk fails, or the storage / tracking objects are not unique.
 */
export function read(latest: Uint8Array, schema: SchemaDocument): Result | null {
  if (latest.length < 8) return null;
  const root = latest[0]! | (latest[1]! << 8);
  const document = schema.classes.find((c) => c.id === root);
  if (!document || document.name !== "ADocument") return null;
  const walker = new WideBlockWalker(schema,
    (declaring, field) => {
      if (declaring.name === "ESSchemaStorage" && (field.name === "m_storedForgeSchemas" || field.name === "m_storedParameterSchemas")) {
        return field.name;
      }
      return declaring.name === "UnitsTracking" && field.name === "m_unitsElemId" ? field.name : null;
    },
    ["std::pair< AString, AString >"]);
  const walk = walker.run(latest, 0, latest.length, root);
  if (walk.error !== null || !walk.rootRead) return null;

  let storage = -1;
  let tracking = -1;
  for (let i = 0; i < walk.queue.length; i += 1) {
    const name = walker.class(walk.queue[i]!)!.name;
    if (name === "ESSchemaStorage") {
      if (storage >= 0) return null;
      storage = i;
    } else if (name === "UnitsTracking") {
      if (tracking >= 0) return null;
      tracking = i;
    }
  }
  if (storage < 0 || tracking < 0) return null;
  const ids = walk.captures.filter((c) => c.queueIndex === tracking && c.field === "m_unitsElemId");
  if (ids.length !== 1 || ids[0]!.integer <= 0n || ids[0]!.integer > 0xffffffffn) return null;
  const unitsElemId = ids[0]!.integer;
  if (!walker.class(walk.queue[storage]!)!.fields.some((f) => f.name === "m_storedForgeSchemas")) {
    return { unitsElemId, units: null, parameters: null };
  }
  const forgeCount = count(walk, storage, "m_storedForgeSchemas");
  const parameterCount = count(walk, storage, "m_storedParameterSchemas");
  const pairs = walk.records.filter((r) => r.queueIndex === storage).map((r) => r.values);
  if (forgeCount < 0n || parameterCount < 0n || BigInt(pairs.length) !== forgeCount + parameterCount) return null;
  const units = map(pairs.slice(0, Number(forgeCount)));
  const parameters = map(pairs.slice(Number(forgeCount)));
  return units && parameters ? { unitsElemId, units, parameters } : null;
}

function count(walk: Walk, queueIndex: number, field: string): bigint {
  const counts = walk.captures.filter((c) => c.queueIndex === queueIndex && c.field === field && c.key.endsWith("#"));
  return counts.length === 1 ? counts[0]!.integer : -1n;
}

function map(pairs: RecordValues[]): SchemaEntry[] | null {
  const entries: SchemaEntry[] = [];
  const keys = new Set<string>();
  for (const pair of pairs) {
    const key = pair.get("first");
    const value = pair.get("second");
    if (typeof key !== "string" || typeof value !== "string" || keys.has(key)) return null;
    keys.add(key);
    entries.push({ key, value });
  }
  return entries;
}
