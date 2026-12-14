/**
 * Checks shared by the RVT writers, after RvtIO (MIT, copyright (c) 2026
 * mahach666; see THIRD-PARTY-NOTICES.md).
 */

import type { RecordWalk, RecordWalker, WalkCapture } from "./record-walker.ts";
import { recordClass, RvtWriteRefused, walkInteger, type RvtWriteSource } from "./source.ts";

const ASSOCIATION_FIELDS = ["m_famParamId", "m_elemPropId", "m_geomTag", "m_bIsSymbol"];

export function unverified(message: string): RvtWriteRefused {
  return new RvtWriteRefused("unverified-parameter-storage", message);
}

/** The root fields of a main-model `ElementHeader`, or null. */
export function mainModelHeader(walker: RecordWalker, header: Uint8Array): RecordWalk | null {
  if (walker.className(recordClass(header)) !== "ElementHeader") return null;
  const walk = walker.walk(header, { rootOnly: true });
  return walk.rootRead && walkInteger(walk, "ElementHeader", "m_designOptionId") === -1n ? walk : null;
}

/**
 * RvtIO's `GlobalParameterWriter.VerifyElementParameter`: every association
 * row of the element must be an ordinary one to a project global parameter,
 * and a global parameter that controls this parameter makes it read-only.
 */
export function verifyElementParameter(
  source: RvtWriteSource,
  elementIds: ReadonlySet<bigint>,
  globals: ReadonlySet<bigint>,
  walk: RecordWalk,
  parameterId: bigint,
): void {
  const { walker, idWidth } = source;
  if (!walk.exact || (globals.size !== 0 && walk.emptyEntityAt >= 0)) {
    throw unverified("The element's parameter associations could not be read exactly.");
  }
  const slots = walk.queue.flatMap((tag, index) => (walker.isA(tag, "ParametrizedElemParamsCellBase") ? [index] : []));
  if (!slots.length) return;
  if (
    slots.length !== 1 ||
    walker.className(walk.queue[slots[0]!]!) !== "ProjectParametrizedElemParamsCell" ||
    walk.emptyEntityAt >= 0
  ) {
    throw unverified("The element has an unsupported parameter association.");
  }
  const slot = slots[0]!;
  const fields = walk.captures.filter((c) => c.queueIndex === slot);
  const counts = fields.filter(
    (c) => c.count && c.declaringClass === "ParametrizedElemParamsCellBase" && c.field === "m_paramDrivenData",
  );
  const rows = fields.filter((c) => c.declaringClass === "ParamIdPair" && ASSOCIATION_FIELDS.includes(c.field));
  if (counts.length !== 1 || rows.length !== Number(counts[0]!.integer) * ASSOCIATION_FIELDS.length) {
    throw unverified("The element's global parameter association list could not be read exactly.");
  }
  let offset = counts[0]!.offset + 4;
  const associations: Array<{ global: bigint; property: bigint; ordinary: boolean }> = [];
  for (let i = 0; i < rows.length; i += ASSOCIATION_FIELDS.length) {
    const [global, property, geomTag, isSymbol] = rows.slice(i, i + ASSOCIATION_FIELDS.length) as [
      WalkCapture, WalkCapture, WalkCapture, WalkCapture,
    ];
    if (
      [global, property, geomTag, isSymbol].some((c, k) => c.field !== ASSOCIATION_FIELDS[k] || c.kind !== "integer") ||
      global.offset !== offset ||
      property.offset !== offset + idWidth ||
      geomTag.offset !== offset + 2 * idWidth ||
      isSymbol.offset !== offset + 2 * idWidth + 4 ||
      global.integer! <= 0n ||
      !globals.has(global.integer!) ||
      property.integer === 0n ||
      property.integer === -1n ||
      property.integer! < -0x80000000n ||
      (property.integer! > 0n && !elementIds.has(property.integer!))
    ) {
      throw unverified("The element has an unverified global parameter association.");
    }
    associations.push({ global: global.integer!, property: property.integer!, ordinary: geomTag.integer === -1n && isSymbol.integer === 0n });
    offset += 2 * idWidth + 4 + 1;
  }
  const counted = new Map<bigint, number>();
  for (const row of associations) counted.set(row.property, (counted.get(row.property) ?? 0) + 1);
  if (associations.some((row) => !row.ordinary || counted.get(row.property)! > 1)) {
    throw unverified("The element has an unverified global parameter association.");
  }
  if (associations.some((row) => row.property === parameterId && row.global > 0n)) {
    throw new RvtWriteRefused("read-only-parameter", "A global parameter controls this element parameter.");
  }
}
