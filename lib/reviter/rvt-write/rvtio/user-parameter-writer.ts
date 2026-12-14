/**
 * Project and shared (user) parameter definitions, bindings and value encoding.
 * Ports `src/RvtIO/Writing/UserParameterWriter.cs` (MIT, copyright (c) 2026
 * mahach666; see THIRD-PARTY-NOTICES.md).
 */

import { RvtWriteRefused } from "../source.ts";
import { BuiltInCategory, StorageType, UnitType } from "./built-ins.ts";
import { dotnetTrim } from "./dotnet-number.ts";
import * as ParameterMeasurement from "./parameter-measurement.ts";
import * as ParameterWriter from "./parameter-writer.ts";
import type { ProjectFamilyReference } from "./project-family-reference.ts";
import type { SchemaClass, SchemaField } from "./tf-schema.ts";
import { ALL_ITEMS_KEY_PREFIX, bodyTag, CaptureKind, type Walk, type WideBlockWalker } from "./wide-block-walker.ts";

export type Prepared = { storage: StorageType; replacement: Uint8Array; quantity: UnitType | null };

const QUALIFIED = new Map<string, readonly string[]>([
  ["ParamElemExternal", ["m_hideWhenNoValue"]],
  ["ParamElem", ["m_pParamDef"]],
  ["ParamDef", ["m_paramElemId", "m_readOnly"]],
  ["ParamDefValue", ["m_specTypeId", "m_unitType", "m_restriction", "m_boundless"]],
  ["ParamDefInt", ["m_lowBound", "m_upBound"]],
  ["ParamDefFamType", ["m_categoryId"]],
  ["NestedFamSymRefElem", ["m_famName", "m_symName", "m_categoryId"]],
  ["ParamDefMaterialBrowse", ["m_unassignedString", "m_extraButtonFlag", "m_includeParams"]],
  ["MaterialElem", ["m_pMaterial"]],
  ["Material", ["m_name"]],
  ["ParamBinding", ["m_paramId", "m_categoryId", "m_elemOrSymbol"]],
]);

export function captureKey(declaring: SchemaClass, field: SchemaField): string | null {
  const c = declaring.name;
  const f = field.name;
  if (c === "Element" && (f === "m_pParamValueSetInt" || f === "m_pParamValueSetDouble" || f === "m_pParamValueSetElementId")) return f;
  if ((c === "ParamValueInt" || c === "ParamValueDouble" || c === "ParamValueElementId") && f === "m_value") return f;
  if ((c === "ParamElemProject" || c === "ParamElemExternal") && f === "m_bindingIds") return ALL_ITEMS_KEY_PREFIX + "bindings";
  return QUALIFIED.get(c)?.includes(f) ? `${c}.${f}` : null;
}

export function hasProjectBinding(walker: WideBlockWalker, definition: Uint8Array | null): boolean {
  if (!definition || definition.length < 2) return false;
  const tag = bodyTag(definition);
  const name = walker.class(tag)?.name;
  if (name !== "ParamElemExternal" && name !== "ParamElemProject") return false;
  const root = walker.run(definition, 0, definition.length, tag, { rootOnly: true });
  const count = root.rootRead ? integer(root, ALL_ITEMS_KEY_PREFIX + "bindings#") : null;
  return count !== null && count > 0n;
}

export function isFamilyTypeDefinition(walker: WideBlockWalker, definition: Uint8Array | null): boolean {
  if (!definition || definition.length < 2) return false;
  const tag = bodyTag(definition);
  const root = walker.run(definition, 0, definition.length, tag, { rootOnly: true });
  const kind = root.rootRead ? integer(root, "ParamElem.m_pParamDef") : null;
  return kind !== null && kind > 0n && walker.class(Number(kind))?.name === "ParamDefFamType";
}

export function prepare(
  walker: WideBlockWalker, ownerClass: string | undefined, category: number | null, definition: Uint8Array | null,
  bindings: ReadonlyMap<bigint, Uint8Array | null>, edit: ParameterWriter.Edit, idWidth: number, material: bigint | null,
  reference: Walk | null, projectReference: ProjectFamilyReference | null, localElementReference: bigint | null,
): Prepared {
  const { walk: def, slot } = readBoundDefinition(walker, ownerClass, category, definition, bindings, edit, edit.value === null);
  const definitionClass = walker.class(bodyTag(definition!))?.name;
  if (walker.class(def.queue[slot]!)?.name === "ParamDefFamType") {
    return encodeFamilyTypeReference(def, slot, edit, idWidth, material, reference, projectReference,
      definitionClass === "ParamElemExternal", localElementReference);
  }
  if (ownerClass === "FamilySymbol" && edit.value === "-1" && definitionClass === "ParamElemProject") material = -1n;
  return encode(walker, def, slot, edit, idWidth, material, false, true);
}

const BINDING_KINDS = new Map<string, [number, number]>([
  ["SWall", [BuiltInCategory.OST_Walls, 1]],
  ["BasicWallType", [BuiltInCategory.OST_Walls, 2]],
  ["RoomElem", [BuiltInCategory.OST_Rooms, 1]],
  ["Floor", [BuiltInCategory.OST_Floors, 1]],
  ["FloorAttributes", [BuiltInCategory.OST_Floors, 2]],
  ["ProfileRoof", [BuiltInCategory.OST_Roofs, 1]],
  ["RoofAttributes", [BuiltInCategory.OST_Roofs, 2]],
  ["Ceiling", [BuiltInCategory.OST_Ceilings, 1]],
  ["CompoundCeilingType", [BuiltInCategory.OST_Ceilings, 2]],
  ["Level", [BuiltInCategory.OST_Levels, 1]],
  ["LevelAttributes", [BuiltInCategory.OST_Levels, 2]],
  ["Grid", [BuiltInCategory.OST_Grids, 1]],
  ["GridAttributes", [BuiltInCategory.OST_Grids, 2]],
  ["GridChain", [BuiltInCategory.OST_GridChains, 1]],
]);

export function readBoundDefinition(
  walker: WideBlockWalker, ownerClass: string | undefined | null, category: number | null, definition: Uint8Array | null,
  bindings: ReadonlyMap<bigint, Uint8Array | null>, edit: ParameterWriter.Edit, clearing: boolean,
): { walk: Walk; slot: number } {
  const loadedFamily = ownerClass === "FamilyInstance" || ownerClass === "FamilySymbol";
  let expectedCategory: number | null;
  let bindingKind: number;
  if (ownerClass === "FamilyInstance") [expectedCategory, bindingKind] = [category, 1];
  else if (ownerClass === "FamilySymbol") [expectedCategory, bindingKind] = [category, 2];
  else {
    const kind = ownerClass ? BINDING_KINDS.get(ownerClass) : undefined;
    if (!kind) throw new RvtWriteRefused("unsupported-parameter-owner", "Writing user parameters on this element class has not been verified.");
    [expectedCategory, bindingKind] = kind;
  }
  if (category === null || !(category < -1) || category !== expectedCategory) {
    throw ParameterWriter.unverified("The element's category or design option could not be verified for writing.");
  }
  if (!definition || definition.length < 2) throw ParameterWriter.unverified("The parameter definition record was not found.");
  const definitionClass = walker.class(bodyTag(definition))?.name;
  const refusal = clearing ? "unsupported-parameter-clear" : "unsupported-parameter";
  if (loadedFamily && definitionClass !== "ParamElemExternal" && (clearing || definitionClass !== "ParamElemProject")) {
    throw new RvtWriteRefused(refusal, clearing
      ? "Clearing requires a shared parameter bound in the project."
      : "This edit requires a parameter bound in the project.");
  }
  if (definitionClass !== "ParamElemExternal" && definitionClass !== "ParamElemProject") {
    throw new RvtWriteRefused("unsupported-parameter", "The parameter must have a project or shared definition bound in this project.");
  }

  const { walk: def, slot } = readDefinition(walker, definition, edit);

  if (clearing && (definitionClass !== "ParamElemExternal" || integer(def, "ParamElemExternal.m_hideWhenNoValue") !== 1n)) {
    throw new RvtWriteRefused(refusal, "This edit requires a shared parameter with HideWhenNoValue.");
  }
  if (loadedFamily && integer(def, ALL_ITEMS_KEY_PREFIX + "bindings#") === 0n) {
    throw new RvtWriteRefused(refusal, "This edit requires a project-bound parameter declared outside the loaded family.");
  }

  const bindingIds = def.captures.filter((c) => c.atRoot && c.key.startsWith(ALL_ITEMS_KEY_PREFIX + "bindings@")).map((c) => c.integer);
  if (bindingIds.length === 0 || integer(def, ALL_ITEMS_KEY_PREFIX + "bindings#") !== BigInt(bindingIds.length) ||
    new Set(bindingIds).size !== bindingIds.length) {
    throw ParameterWriter.unverified("The parameter has no verified category bindings.");
  }
  let matches = 0;
  for (const id of bindingIds) {
    const binding = bindings.get(id);
    if (!binding) throw ParameterWriter.unverified("A declared parameter binding could not be found exactly.");
    const resolved = walker.run(binding, 0, binding.length, bodyTag(binding));
    const boundCategory = integer(resolved, "ParamBinding.m_categoryId");
    const elemOrSymbol = integer(resolved, "ParamBinding.m_elemOrSymbol");
    if (!resolved.exact || integer(resolved, "m_id") !== id || integer(resolved, "ParamBinding.m_paramId") !== edit.parameterId ||
      boundCategory === null || (elemOrSymbol !== 1n && elemOrSymbol !== 2n)) {
      throw ParameterWriter.unverified("A declared parameter binding could not be read exactly.");
    }
    if (boundCategory === BigInt(category)) {
      if (elemOrSymbol !== BigInt(bindingKind)) throw ParameterWriter.unverified("The parameter binding targets a different instance or type.");
      matches += 1;
    }
  }
  if (matches !== 1) throw ParameterWriter.unverified("The category has no unique applicable parameter binding.");
  return { walk: def, slot };
}

export function readDefinition(walker: WideBlockWalker, definition: Uint8Array, edit: ParameterWriter.Edit): { walk: Walk; slot: number } {
  const def = walker.run(definition, 0, definition.length, bodyTag(definition));
  const paramDefClass = def.exact && integer(def, "m_id") === edit.parameterId ? integer(def, "ParamElem.m_pParamDef") : null;
  const slots = paramDefClass === null ? [] : def.queue.flatMap((tag, index) => (BigInt(tag) === paramDefClass ? [index] : []));
  const slot = slots.length === 1 ? slots[0]! : -1;
  const readOnly = slot >= 0 && integer(def, "ParamDef.m_paramElemId", slot) === edit.parameterId
    ? integer(def, "ParamDef.m_readOnly", slot)
    : null;
  if (readOnly === null) throw ParameterWriter.unverified("The parameter definition could not be read exactly.");
  if (readOnly !== 0n) throw new RvtWriteRefused("read-only-parameter", `Parameter ${edit.parameterId} is marked read-only in its definition.`);
  return { walk: def, slot };
}

/** `int.TryParse(text, NumberStyles.Integer, InvariantCulture)`. */
function tryParseInt(text: string): number | null {
  const match = /^[\t\n\v\f\r ]*([+-]?)([0-9]+)[\t\n\v\f\r ]*\0*$/.exec(text);
  if (!match) return null;
  const value = BigInt(match[2]!) * (match[1] === "-" ? -1n : 1n);
  return value >= -0x80000000n && value <= 0x7fffffffn ? Number(value) : null;
}

export function encode(
  walker: WideBlockWalker, def: Walk, slot: number, edit: ParameterWriter.Edit, idWidth: number, material: bigint | null,
  familyReset = false, includeCurrency = false,
): Prepared {
  const defClassName = walker.class(def.queue[slot]!)?.name;
  const empty = new Uint8Array(0);
  if (defClassName === "ParamDefString") {
    return {
      storage: StorageType.String,
      replacement: edit.value === null && !familyReset ? empty : ParameterWriter.encodeText(edit.value ?? ""),
      quantity: null,
    };
  }
  if (defClassName === "ParamDefInt" || defClassName === "ParamDefYesNo") {
    const min = defClassName === "ParamDefYesNo" ? 0n : integer(def, "ParamDefInt.m_lowBound", slot);
    const max = defClassName === "ParamDefYesNo" ? 1n : integer(def, "ParamDefInt.m_upBound", slot);
    if (min === null || max === null || min > max) throw ParameterWriter.unverified("The integer parameter's bounds could not be read exactly.");
    if (edit.value === null) {
      if (familyReset) throw unsupportedFamilyReset();
      return { storage: StorageType.Integer, replacement: empty, quantity: null };
    }
    const value = tryParseInt(edit.value);
    if (value === null || BigInt(value) < min || BigInt(value) > max) throw invalidValue(edit, `An integer between ${min} and ${max} is required.`);
    const bytes = new Uint8Array(4);
    new DataView(bytes.buffer).setInt32(0, value, true);
    return { storage: StorageType.Integer, replacement: bytes, quantity: null };
  }
  const quantity = defClassName === "ParamDefValue" && integer(def, "ParamDefValue.m_restriction", slot) === 1n &&
    integer(def, "ParamDefValue.m_boundless", slot) === 0n
    ? ParameterMeasurement.spec(def, slot, "ParamDefValue", includeCurrency, true)
    : null;
  if (quantity !== null) {
    if (edit.value === null) {
      if (familyReset) throw unsupportedFamilyReset();
      return { storage: StorageType.Double, replacement: empty, quantity };
    }
    const value = ParameterMeasurement.parse(quantity, edit.value);
    if (value === null) {
      throw invalidValue(edit, quantity === UnitType.UT_Number || quantity === UnitType.UT_Currency
        ? "A finite number in invariant format is required."
        : "A finite number and a matching unit are required, separated by a space.");
    }
    return { storage: StorageType.Double, replacement: ParameterWriter.encodeDouble(value), quantity };
  }
  if (defClassName === "ParamDefMaterialBrowse" && integer(def, "ParamDefMaterialBrowse.m_unassignedString", slot) === 0n &&
    integer(def, "ParamDefMaterialBrowse.m_extraButtonFlag", slot) === -1n &&
    integer(def, "ParamDefMaterialBrowse.m_includeParams", slot) === 0n) {
    if (edit.value === null && !familyReset) return { storage: StorageType.ElementId, replacement: empty, quantity: null };
    if (edit.value === null) material = -1n;
    if (material === null) throw invalidValue(edit, "Expected the positive ID of an existing material in the source file.");
    return { storage: StorageType.ElementId, replacement: encodeElementId(material, idWidth), quantity: null };
  }
  throw new RvtWriteRefused("unsupported-parameter", `The data type of parameter ${edit.parameterId} has not been verified for writing.`);
}

function unsupportedFamilyReset(): RvtWriteRefused {
  return new RvtWriteRefused("unsupported-parameter-clear",
    "Family parameters can be reset to empty text or By Category for materials. Numeric values require an explicit assignment.");
}

/** `long.TryParse(value, NumberStyles.None)` when positive, else null. */
export function referenceId(value: string | null): bigint | null {
  if (value === null || !/^[0-9]+$/.test(value)) return null;
  const id = BigInt(value);
  return id > 0n && id <= 0x7fffffffffffffffn ? id : null;
}

export function encodeFamilyTypeReference(
  definition: Walk, slot: number, edit: ParameterWriter.Edit, idWidth: number, material: bigint | null, reference: Walk | null,
  projectReference: ProjectFamilyReference | null, sharedProjectBinding = false, localElementReference: bigint | null = null,
): Prepared {
  const referenceCategory = integer(definition, "ParamDefFamType.m_categoryId", slot);
  if (referenceCategory === null || referenceCategory >= 0n) throw ParameterWriter.unverified("The family type reference category could not be verified.");
  if (edit.value === null) return { storage: StorageType.ElementId, replacement: new Uint8Array(0), quantity: null };
  const id = edit.value === "-1" ? -1n : referenceId(edit.value);
  if (id === null) throw invalidValue(edit, "Expected -1 or a project element ID.");
  const verifiedProjectType = projectReference !== null && (sharedProjectBinding || projectReference.category === referenceCategory);
  if (id !== -1n && id !== material && !verifiedProjectType && !(sharedProjectBinding && id === localElementReference) &&
    (reference === null || !reference.exact || reference.emptyEntityAt >= 0 ||
      integer(reference, "m_id") !== id ||
      integer(reference, "NestedFamSymRefElem.m_categoryId") !== referenceCategory ||
      rootName(reference, "NestedFamSymRefElem.m_symName") === null ||
      rootName(reference, "NestedFamSymRefElem.m_famName") === null)) {
    throw invalidValue(edit, sharedProjectBinding ? "Expected a verified local element or nested family type reference."
      : "Expected a verified material or family type reference in the parameter's category.");
  }
  return { storage: StorageType.ElementId, replacement: encodeElementId(id, idWidth), quantity: null };
}

export function verifyFamilyReferenceOwner(
  family: Walk, reference: Walk | null, projectReference: ProjectFamilyReference | null, edit: ParameterWriter.Edit, independentType = false,
): void {
  if (projectReference !== null) {
    const owner = integer(family, "m_id");
    if (owner === null) throw ParameterWriter.unverified("The referring family could not be identified.");
    if (owner === projectReference.familyId) throw invalidValue(edit, "The referenced type belongs to the family being edited.");
    if (projectReference.dependencies.has(owner) && (!independentType || projectReference.sharedNestedOwner !== owner)) {
      throw ParameterWriter.unverified("The referenced type has a dependency on the family being edited.");
    }
  }
  const targetFamily = reference !== null ? rootName(reference, "NestedFamSymRefElem.m_famName") : null;
  if (targetFamily !== null) {
    const ownerFamily = rootName(family, "FamilyBase.m_name");
    if (ownerFamily === null || targetFamily.toUpperCase() === ownerFamily.toUpperCase()) {
      throw invalidValue(edit, "The nested type does not identify a different family from the owner.");
    }
  }
}

export function rootName(record: Walk, key: string): string | null {
  const names = record.captures.filter((field) => field.atRoot && field.key === key);
  const name = names.length === 1 ? names[0]!.text : null;
  return name && dotnetTrim(name) !== "" ? name : null;
}

export function encodeElementId(id: bigint, idWidth: number): Uint8Array {
  const bytes = new Uint8Array(idWidth);
  const view = new DataView(bytes.buffer);
  if (idWidth === 8) view.setBigInt64(0, id, true);
  else {
    if (id < -0x80000000n || id > 0x7fffffffn) throw new RangeError("Arithmetic operation resulted in an overflow.");
    view.setInt32(0, Number(id), true);
  }
  return bytes;
}

export function materialName(walker: WideBlockWalker, walk: Walk, id: bigint): string | null {
  const tag = walk.exact && walk.emptyEntityAt < 0 && integer(walk, "m_id") === id ? integer(walk, "MaterialElem.m_pMaterial") : null;
  if (tag === null || walker.class(Number(tag))?.name !== "Material") return null;
  const slots = walk.queue.flatMap((cls, index) => (BigInt(cls) === tag ? [index] : []));
  if (slots.length !== 1) return null;
  const names = walk.captures.filter((c) => c.queueIndex === slots[0] && c.key === "Material.m_name");
  return names.length === 1 && names[0]!.text ? names[0]!.text : null;
}

/** RvtIO's `UserParameterWriter.Integer`: the one integer or pointer-class capture under `key` in the queue entry (-1 for the root). */
export function integer(walk: Walk, key: string, queueIndex = -1): bigint | null {
  let found = null;
  for (const c of walk.captures) {
    if (c.queueIndex !== queueIndex || c.key !== key) continue;
    if (found !== null) return null;
    found = c;
  }
  return found !== null && (found.kind === CaptureKind.Integer || found.kind === CaptureKind.PointerClass) ? found.integer : null;
}

function invalidValue(edit: ParameterWriter.Edit, message: string): RvtWriteRefused {
  return new RvtWriteRefused("invalid-parameter-value", `Parameter ${edit.parameterId}: ${message}`);
}
