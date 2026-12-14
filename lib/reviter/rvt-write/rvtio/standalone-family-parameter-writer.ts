/**
 * Values of family types in a standalone family file (.rfa): the parameters the family declares (with formula
 * recalculation), a few built-in identity fields and Default Elevation, and the `PartAtom` metadata stream Revit
 * keeps beside them.
 *
 * Port of RvtIO `src/RvtIO/Writing/StandaloneFamilyParameterWriter.cs` (MIT, copyright (c) 2026 mahach666; see
 * THIRD-PARTY-NOTICES.md), with the episode GUID table read of `RvtFileReader.ParseEpisodeGuids`,
 * `ElementExportIds.EpisodeGuid` and `BipHelpers.ParseGuidFromForgeId`. Everything is ported.
 */

import { RvtWriteRefused } from "../source.ts";
import type { PartitionTags } from "../partition-stream.ts";
import { tryGetCategoryName } from "./built-in-category-names.ts";
import { BuiltInCategory, BuiltInParameter, StorageType, UnitType } from "./built-ins.ts";
import { INVARIANT, tryParseDouble } from "./dotnet-number.ts";
import * as ElemTableLayout from "./elem-table-layout.ts";
import * as FamilyDocument from "./family-document.ts";
import * as FamilyFormulaPropagation from "./family-formula-propagation.ts";
import * as FamilyTypeTable from "./family-type-table.ts";
import { FormulaParameterStorage } from "./formula-parameter-storage.ts";
import * as ImportedImageReference from "./imported-image-reference.ts";
import * as LoadedFamilyParameterWriter from "./loaded-family-parameter-writer.ts";
import { readPagedGzipStream } from "./paged-gzip-stream.ts";
import * as ParameterFormulaEvaluator from "./parameter-formula-evaluator.ts";
import * as ParameterMeasurement from "./parameter-measurement.ts";
import * as ParameterWriter from "./parameter-writer.ts";
import type { RvtRoot } from "./root.ts";
import { FormatsSchema, readTfSchema, type SchemaClass, type SchemaField } from "./tf-schema.ts";
import * as UserParameterWriter from "./user-parameter-writer.ts";
import * as WideDocument from "./wide-document.ts";
import { ALL_ITEMS_KEY_PREFIX, CaptureKind, guidString, WideBlockWalker, type Capture, type Walk } from "./wide-block-walker.ts";
import { elementsOf, loadXDocument, saveXDocument, XAttribute, XElement, XmlError, XText, type XDocument, type XName } from "./xml-linq.ts";

type FamilyStore = LoadedFamilyParameterWriter.FamilyStore;
type FamilyType = FamilyTypeTable.StoredType;
type NamedValue = LoadedFamilyParameterWriter.NamedValue;
type PlanResult = ParameterWriter.PlanResult;
type Pending = ParameterWriter.Pending;

const { integer } = UserParameterWriter;
const { unverified, replaceValue, encodeCost, encodeDouble, encodeText, validateText } = ParameterWriter;
const { findRow, location, readStore } = LoadedFamilyParameterWriter;
const { NONE_NAME, pointerSlot, readId, readName } = ImportedImageReference;

/** One edit of a family type: the type by name, the parameter by id, and the value (null clears it). */
export class Edit {
  readonly typeName: string;
  readonly parameterId: bigint;
  readonly value: string | null;
  constructor(typeName: string, parameterId: bigint, value: string | null) {
    this.typeName = typeName;
    this.parameterId = parameterId;
    this.value = value;
  }
}

type FamilyDefinition = { walk: Walk; slot: number; mode: number; sharedGuid: string | null };

class BuiltInField {
  readonly name: string;
  readonly type: string;
  readonly displayName: string | null;
  readonly quantity: UnitType | null;
  constructor(name: string, type: string, displayName: string | null = null, quantity: UnitType | null = null) {
    this.name = name;
    this.type = type;
    this.displayName = displayName;
    this.quantity = quantity;
  }
  get storage(): StorageType {
    return this.quantity !== null ? StorageType.Double : this.type === "Image" ? StorageType.ElementId : StorageType.String;
  }
  get isIdentity(): boolean {
    return this.storage === StorageType.String || this.quantity === UnitType.UT_Currency;
  }
}

const BUILT_IN_FIELDS = new Map<bigint, BuiltInField>([
  [BigInt(BuiltInParameter.ALL_MODEL_TYPE_COMMENTS), new BuiltInField("Type_Comments", "Text", "Type Comments")],
  [BigInt(BuiltInParameter.ALL_MODEL_DESCRIPTION), new BuiltInField("Description", "Text")],
  [BigInt(BuiltInParameter.ALL_MODEL_MANUFACTURER), new BuiltInField("Manufacturer", "Text")],
  [BigInt(BuiltInParameter.ALL_MODEL_MODEL), new BuiltInField("Model", "Text")],
  [BigInt(BuiltInParameter.ALL_MODEL_URL), new BuiltInField("URL", "URL")],
  [BigInt(BuiltInParameter.ALL_MODEL_COST), new BuiltInField("Cost", "Currency", null, UnitType.UT_Currency)],
  [BigInt(BuiltInParameter.FIRE_RATING), new BuiltInField("Fire_Rating", "Text", "Fire Rating")],
  [BigInt(BuiltInParameter.FAMILY_FREEINST_DEFAULT_ELEVATION), new BuiltInField("Default_Elevation", "Length", "Default Elevation", UnitType.UT_Length)],
  [BigInt(BuiltInParameter.ALL_MODEL_TYPE_IMAGE), new BuiltInField("Type_Image", "Image", "Type Image")],
]);
const ATOM = "http://www.w3.org/2005/Atom";
const PART_ATOM = "urn:schemas-autodesk-com:partatom";
const atom = (local: string): XName => ({ ns: ATOM, local });
const partAtom = (local: string): XName => ({ ns: PART_ATOM, local });
const CONSTRAINT_FIELDS = ["m_paramExprs", "m_drivenDimSegs", "m_additionalParamExprs", "m_dimSegDataMap"];
const LOCAL_SHARED_PREFIX = "revit.local.shared:";

const category = (id: number) => BigInt(id);
const OST_DOORS = category(BuiltInCategory.OST_Doors);
const OST_WINDOWS = category(BuiltInCategory.OST_Windows);
const OST_FURNITURE = category(BuiltInCategory.OST_Furniture);
const OST_GENERIC_MODEL = category(BuiltInCategory.OST_GenericModel);

/** The kind of value of a built-in family parameter whose storage is established; null for any other. */
export function verifiedStorage(parameterId: bigint): StorageType | null {
  return BUILT_IN_FIELDS.get(parameterId)?.storage ?? null;
}

export function validate(parameterId: bigint, value: string | null): void {
  if (parameterId < 0n) {
    if (!BUILT_IN_FIELDS.has(parameterId)) {
      throw new RvtWriteRefused("unsupported-parameter", "This built-in family parameter has not been verified for writing.");
    }
    if (value === null) throw new RvtWriteRefused("unsupported-parameter-clear", "Built-in family parameters require an explicit assignment.");
    validateText(value);
    return;
  }
  ParameterWriter.validate(parameterId, value);
}

const CAPTURED = new Map<string, readonly string[]>([
  ["ADocument", ["m_ownerFamilyId", "m_ownerFamilyContainingGroupId"]],
  ["FamilyBase", ["m_pFamilyTypes", "m_bHasLabeledDimensions", "m_contentProtected", "m_name"]],
  ["Family", ["m_oFamDimConstrMgr"]],
  ["FamilyTypeTable", ["m_idx", "m_pairs"]],
  ["FamilyTypePair", ["name"]],
  ["ParamIdPair", ["m_famParamId"]],
  ["DimSegInfo", ["m_paramId"]],
  ["ParamExprEntry", ["m_paramId"]],
  ["ParamExpr", ["m_entries"]],
  ["ParamDef", ["m_caption", "m_typeId", "m_userVisible"]],
  ["ParamDefFamType", ["m_categoryId"]],
  ["ParamElemExternal", ["m_externalParamKey"]],
  ["FamDimConstrMgrImpl", CONSTRAINT_FIELDS],
]);

export function captureKey(declaring: SchemaClass, field: SchemaField): string | null {
  if (declaring.name === "AUnits" && field.name === "m_formatOptionsArr") return ParameterMeasurement.LEGACY_FORMATS;
  if (CAPTURED.get(declaring.name)?.includes(field.name)) return declaring.name + "." + field.name;
  if (declaring.name === "Element" && field.name === "m_id") return field.name;
  return ImportedImageReference.captureKey(declaring, field) ?? UserParameterWriter.captureKey(declaring, field)
    ?? LoadedFamilyParameterWriter.captureKey(declaring, field)
    ?? ParameterFormulaEvaluator.captureKey(declaring, field);
}

type Location = { offset: number; length: number; replacement: Uint8Array };
type Staged = { id: bigint; storage: StorageType; replacement: Uint8Array };
type Encoded = { storage: StorageType; replacement: Uint8Array; quantity: UnitType | null };
type ReferenceNames = { type: string | null; before: string | null; after: string | null };

export function plan(root: RvtRoot, tags: PartitionTags, idWidth: number, edit: Edit, pending: Pending): PlanResult | null {
  const builtIn = BUILT_IN_FIELDS.get(edit.parameterId) ?? null;
  const schema = readTfSchema(root);
  if (!schema) throw unverified("The family schema could not be read exactly.");
  const formats = new FormatsSchema(schema);
  const walker = new WideBlockWalker(schema, captureKey, ["ForgeTypeId", "FormatOptions", "AUnits"]);
  const latest = readPagedGzipStream(root, "Global", "Latest");
  const header = latest ? FamilyDocument.header(latest, formats, walker) : null;
  if (!latest || !header) throw unverified("The family document header could not be located.");
  const familyId = FamilyDocument.ownerOf(header);
  if (familyId === null) throw unverified("The family document's owner could not be verified.");

  const table = ElemTableLayout.idWidth(formats) === idWidth ? readPagedGzipStream(root, "Global", "ElemTable") : null;
  const elements = table ? ElemTableLayout.tryParse(table, formats) : null;
  if (!elements) throw unverified("Global/ElemTable could not be read exactly.");
  const active = new Set(elements.map((row) => BigInt.asUintN(64, row.id)));
  if (!active.has(BigInt.asUintN(64, familyId))) throw unverified("The document's owner family is absent from the element table.");
  const definitionIndex = elements.findIndex((element) => element.id === edit.parameterId);
  if (builtIn === null && definitionIndex < 0) {
    throw new RvtWriteRefused("missing-parameter-definition", `Parameter definition ${edit.parameterId} is absent from the family.`);
  }

  const seen = new Set<bigint>();
  const materials = new Map<bigint, string>();
  const images = new Map<bigint, Walk | null>();
  const nestedTypes = new Map<bigint, Walk>();
  const nestedFamilies = new Map<bigint, Walk>();
  const units = new Map<bigint, Walk>();
  const definitions = new Map<bigint, Uint8Array>();
  const externalReferences = new Set<bigint>();
  let body: Uint8Array | null = null;
  let family: Walk | null = null;
  let partition = -1;
  let familyClass = -1;
  ParameterWriter.scanPartitions(root, tags, idWidth, (number, record) => {
    if (record.block !== 0 || record.channel !== 102 || !active.has(record.owner)) return;
    if (seen.has(record.owner) || record.body.length < 2) throw unverified(`Family element ${record.owner} has an ambiguous record.`);
    seen.add(record.owner);
    const owner = BigInt.asIntN(64, record.owner);
    const cls = record.body[0]! | (record.body[1]! << 8);
    const data = record.body.slice();
    const walk = walker.run(data, 0, data.length, cls);
    if (!walk.exact || walk.emptyEntityAt >= 0 || integer(walk, "m_id") !== owner) {
      throw unverified(`Family element ${record.owner} could not be read exactly for dependency checks.`);
    }
    const className = walker.class(cls)?.name ?? null;
    if (className === "MaterialElem") {
      const name = UserParameterWriter.materialName(walker, walk, owner);
      if (name !== null) materials.set(owner, name);
    }
    if ((builtIn === null || builtIn.storage === StorageType.ElementId) && (className === "ImageSymbol" || className === "ImageHolder")) {
      images.set(owner, walk);
    }
    if (className === "UnitsElem") units.set(record.owner, walk);
    const isOwner = owner === familyId;
    if (!isOwner && builtIn === null && className === "Family") nestedFamilies.set(owner, walk);
    if (builtIn === null && className === "FamilySymbol") nestedTypes.set(owner, walk);
    if (walker.isA(cls, "ParamElemGlobal")) throw unverified("The parameter may participate in a global, element, or dimension association.");
    for (const capture of walk.captures) {
      if (capture.key === "ParamIdPair.m_famParamId" || capture.key === "DimSegInfo.m_paramId" || capture.key === "ParamExprEntry.m_paramId"
        || (!isOwner && capture.key === "formula-reference")) {
        externalReferences.add(capture.integer);
      }
    }
    if (builtIn !== null) LoadedFamilyParameterWriter.checkFormulaDependencies(walk, edit.parameterId);
    if (isOwner) {
      if (className !== "Family") throw unverified("The owner element is outside the verified family scope.");
      body = data;
      family = walk;
      partition = number;
      familyClass = cls;
    }
    if (className === "ParamElemFamily" || className === "ParamElemExternal") definitions.set(owner, data);
  }, pending);
  if (seen.size !== active.size || [...active].some((id) => !seen.has(id)) || family === null || body === null) {
    throw unverified("The family element records are incomplete.");
  }
  const ownerWalk: Walk = family;
  const ownerBody: Uint8Array = body;
  if (externalReferences.has(edit.parameterId)) {
    throw unverified("The parameter is used by an external formula or may participate in an element or dimension association.");
  }
  const familyCategory = integer(ownerWalk, "FamilyBase.m_categoryId");
  const independentOfDoorConstraints = builtIn?.isIdentity === true && familyCategory === OST_DOORS;
  const manager = integer(ownerWalk, "Family.m_oFamDimConstrMgr");
  const managerSlots = manager === null ? [] : ownerWalk.queue.map((tag, index) => ({ tag, index })).filter((p) => BigInt(p.tag) === manager);
  const constraintSlot = managerSlots.length === 1 ? managerSlots[0]!.index : -1;
  if (integer(ownerWalk, "FamilyBase.m_contentProtected") !== 0n || integer(ownerWalk, "FamilyBase.m_bHasLabeledDimensions") !== 0n
    || manager === null || managerSlots.length !== 1
    || CONSTRAINT_FIELDS.some((name) => {
      const count = integer(ownerWalk, "FamDimConstrMgrImpl." + name + "#", constraintSlot);
      return count === null || count < 0n || (!independentOfDoorConstraints && count !== 0n);
    })
    || (independentOfDoorConstraints && !hasExactConstraintReferences(ownerWalk, constraintSlot))) {
    throw unverified("The family has protection or dimension constraints outside the verified write scope.");
  }

  let wideDocument: { value: WideDocument.Result | null } | null = null;
  const readWideDocument = (): WideDocument.Result | null => (wideDocument ??= { value: WideDocument.read(latest, schema) }).value;

  const readImageAssignment = (value: string): { id: bigint; name: string } => {
    const id = readId(value);
    const name = readName(walker, images, id);
    if (name === null) {
      throw new RvtWriteRefused("invalid-parameter-value", "The image ID does not identify a verified image imported into this family.");
    }
    validateText(name);
    return { id, name };
  };

  if (builtIn !== null) return planBuiltIn(builtIn, ownerWalk, ownerBody);

  const { types, current } = readTypes(walker, ownerWalk);
  const selected = findType(types, edit.typeName);
  const rootStore = readStore(walker, ownerWalk, "FamilyBase.m_familyParams");
  const requested = rootStore.rows.filter((r) => r.id === edit.parameterId);
  if (requested.length === 1 && requested[0]!.fields[1]!.integer !== 0n) {
    throw new RvtWriteRefused("read-only-parameter", "A formula drives the family parameter.");
  }
  const parsed = new Map<bigint, FamilyDefinition>();
  const definitionOf = (id: bigint): FamilyDefinition => {
    const saved = parsed.get(id);
    if (saved) return saved;
    const data = definitions.get(id);
    if (!data) throw new RvtWriteRefused("unsupported-parameter", "The parameter must have a family or shared definition.");
    const declarations = rootStore.rows.filter((row) => row.id === id);
    if (declarations.length !== 1 || (declarations[0]!.instance !== 0n && declarations[0]!.instance !== 1n)) {
      throw unverified("The parameter is not declared by the owner family.");
    }
    const mode = Number(declarations[0]!.instance);
    const { walk: def, slot } = UserParameterWriter.readDefinition(walker, data, new ParameterWriter.Edit(familyId, id, null));
    const shared = walker.class(data[0]! | (data[1]! << 8))?.name === "ParamElemExternal";
    if (shared ? integer(def, ALL_ITEMS_KEY_PREFIX + "bindings#") !== 0n : integer(def, "ParamElemFamily.m_instanceParam") !== BigInt(mode)) {
      throw unverified("The parameter definition does not match the family declaration.");
    }
    const guid = shared ? readSharedGuid(root, formats, elements[elements.findIndex((element) => element.id === id)]!, def, slot) : null;
    const definition: FamilyDefinition = { walk: def, slot, mode, sharedGuid: guid };
    parsed.set(id, definition);
    return definition;
  };
  const input = definitionOf(edit.parameterId);
  const valueEdit = new ParameterWriter.Edit(familyId, edit.parameterId, edit.value);
  const definitionClass = walker.class(input.walk.queue[input.slot]!)?.name ?? null;
  const familyTypeReference = definitionClass === "ParamDefFamType";
  const imageReference = definitionClass === "ParamDefImageSymbolBrowseEdit";
  let reference = UserParameterWriter.referenceId(edit.value);
  const material = reference !== null && materials.has(reference) ? reference : null;
  let nestedReferenceName: string | null = null;
  let imageReferenceName: string | null = null;

  const referencePartAtomName = (target: bigint): string | null => {
    if (target === -1n || materials.has(target)) return null;
    const symbol = nestedTypes.get(target);
    const ownerId = symbol ? integer(symbol, "FamilySymbol.m_familyId") : null;
    const owner = ownerId !== null ? nestedFamilies.get(ownerId) : undefined;
    const info = symbol && owner && integer(owner, "FamilyBase.m_inPlace") === 0n ? pointerSlot(walker, symbol, "Symbol.m_symbolInfo", "SymbolInfo") : null;
    const typeNames = symbol && info !== null ? symbol.captures.filter((c) => c.queueIndex === info && c.key === "SymbolInfo.m_name") : [];
    const familyNames = owner ? owner.captures.filter((c) => c.atRoot && c.key === "FamilyBase.m_name") : [];
    if (!symbol || integer(symbol, "FamilySymbol.m_masterId") !== -1n || integer(symbol, "FamilySymbol.m_ownerInstanceId") !== -1n
      || ownerId === null || !owner || integer(owner, "FamilyBase.m_inPlace") !== 0n || info === null
      || typeNames.length !== 1 || !typeNames[0]!.text || familyNames.length !== 1 || !familyNames[0]!.text) {
      throw unverified("The nested family type reference or its name could not be verified.");
    }
    return familyNames[0]!.text + " : " + typeNames[0]!.text;
  };

  const encodeFamilyTypeReference = (): Encoded => {
    const targetCategory = integer(input.walk, "ParamDefFamType.m_categoryId", input.slot);
    if (targetCategory === null || targetCategory >= 0n) throw unverified("The family type parameter definition is outside the verified layout.");
    if (edit.value === null) throw new RvtWriteRefused("unsupported-parameter-clear", "Family type references require an explicit assignment.");
    if (edit.value === "-1") reference = -1n;
    const target = reference;
    if (target === null || (target !== -1n && !nestedTypes.has(target) && !materials.has(target))) {
      throw new RvtWriteRefused("invalid-parameter-value", "Expected -1 or the ID of an existing nested family type or material in the family file.");
    }
    nestedReferenceName = referencePartAtomName(target);
    return { storage: StorageType.ElementId, replacement: UserParameterWriter.encodeElementId(target, idWidth), quantity: null };
  };

  const encodeImageReference = (): Encoded => {
    if (input.sharedGuid !== null || input.mode !== 0 || integer(input.walk, "ParamDef.m_userVisible", input.slot) !== 1n) {
      throw unverified("The image parameter is outside the verified custom type scope.");
    }
    if (edit.value === null) throw new RvtWriteRefused("unsupported-parameter-clear", "Image references require an explicit assignment.");
    const { id, name } = readImageAssignment(edit.value);
    imageReferenceName = name;
    return { storage: StorageType.ElementId, replacement: UserParameterWriter.encodeElementId(id, idWidth), quantity: null };
  };

  const { storage, replacement, quantity }: Encoded = familyTypeReference ? encodeFamilyTypeReference()
    : imageReference ? encodeImageReference()
      : UserParameterWriter.encode(walker, input.walk, input.slot, valueEdit, idWidth, material, true, true);
  const calculated = FamilyFormulaPropagation.recalculate(walker, ownerWalk, ownerBody, [...types.map((type) => type.values), rootStore],
    selected.values, selected === current ? rootStore : null, edit.parameterId, replacement, idWidth, (id) => !externalReferences.has(id),
    (id) => {
      const definition = definitionOf(id);
      return FormulaParameterStorage.read(walker, definition.walk, definition.slot, true);
    });

  const metadata = readPartAtom(root, pending);
  const part = findPart(metadata, edit.typeName);
  let metadataChanged = false;
  const locations: Location[] = [];
  const staged: Staged[] = [];

  const stage = (id: bigint, storageType: StorageType, bytes: Uint8Array, unit: UnitType | null, text: string | null, computed: boolean): void => {
    const definition = definitionOf(id);
    const readRow = (store: FamilyStore): NamedValue => {
      const row = computed ? FamilyFormulaPropagation.findFormulaRow(store, id) : findRow(store, id, definition.mode)!;
      if (row.instance !== BigInt(definition.mode)) throw unverified("The family formula result has a different instance or type scope.");
      return row;
    };
    const row = readRow(selected.values);
    const value = location(row, storageType, idWidth);
    const old = ownerBody.subarray(value.offset, value.offset + value.length);
    if (!computed && (unit === UnitType.UT_Currency || ParameterMeasurement.isAdditionalSpec(unit))) {
      ParameterFormulaEvaluator.verifyStableChange(readDouble(old, 0), readDouble(bytes, 0));
    }
    if (selected === current) {
      const copy = location(readRow(rootStore), storageType, idWidth);
      if (copy.offset === value.offset || !equalBytes(ownerBody.subarray(copy.offset, copy.offset + copy.length), old)) {
        throw unverified("The active type and the current family parameter value disagree.");
      }
      if (!equalBytes(old, bytes)) locations.push({ offset: copy.offset, length: copy.length, replacement: bytes });
    }
    if (!equalBytes(old, bytes)) locations.push({ offset: value.offset, length: value.length, replacement: bytes });
    staged.push({ id, storage: storageType, replacement: bytes });

    const original = row.value(storageType);
    if (familyTypeReference && !computed) {
      metadataChanged = updateFamilyTypePartAtom(metadata, part, definition, familyCategory, referencePartAtomName(original.integer),
        nestedReferenceName) || metadataChanged;
      return;
    }
    let display: ParameterMeasurement.DisplayValue | null = null;
    if (definition.mode === 0 && unit !== null) {
      const document = readWideDocument();
      const displayUnits = document ? units.get(document.unitsElemId) : undefined;
      if (displayUnits) {
        display = ParameterMeasurement.display(unit, walker, displayUnits, original.real, readDouble(bytes, 0));
        if (display === null && unit === UnitType.UT_Number) throw unverified("The family display format for the Number parameter could not be verified.");
      }
    }
    let referenceNames: ReferenceNames = { type: null, before: null, after: null };
    if (storageType === StorageType.ElementId) {
      if (imageReference && !computed) {
        const before = readName(walker, images, original.integer);
        if (before === null) throw unverified("The stored image does not identify a verified image imported into this family.");
        referenceNames = { type: "Image", before, after: imageReferenceName };
      } else {
        if (edit.value !== null && material === null) throw new Error("Nullable object must have a value.");
        referenceNames = {
          type: "Material",
          before: original.integer === -1n ? "<By Category>" : materials.get(original.integer) ?? null,
          after: edit.value === null ? "<By Category>" : materials.get(material!) ?? null,
        };
      }
    }
    metadataChanged = updatePartAtom(part, definition.walk, definition.slot, definition.sharedGuid, definition.mode, storageType, original,
      bytes, text, display, referenceNames) || metadataChanged;
  };

  stage(edit.parameterId, storage, replacement, quantity, edit.value, false);
  for (const result of calculated) {
    const format = result.format;
    stage(result.id, format.storage, result.replacement, format.storage === StorageType.Double ? format.unit : null,
      format.storage === StorageType.String ? format.decode(result.replacement).text : null, true);
  }

  const atomBytes = metadataChanged ? serializePartAtom(metadata) : null;
  if (locations.length === 0) return atomBytes === null ? null : ParameterWriter.planResult([], { path: "PartAtom", bytes: atomBytes });

  let updated = ownerBody;
  for (const edited of stableDescending(locations, (l) => l.offset)) {
    updated = replaceValue(updated, edited.offset, edited.length, edited.replacement);
  }
  const verified = walker.run(updated, 0, updated.length, familyClass);
  const { types: checkedTypes, current: checkedCurrent } = readTypes(walker, verified);
  const checkedType = checkedTypes.filter((type) => type.name === edit.typeName);
  if (checkedCurrent.name !== current.name || checkedType.length !== 1) {
    throw unverified("The edited record changed the current type or lost the requested type.");
  }
  const verify = (store: FamilyStore): void => {
    for (const item of staged) {
      const row = FamilyFormulaPropagation.findFormulaRow(store, item.id);
      const at = location(row, item.storage, idWidth);
      if (row.instance !== BigInt(definitionOf(item.id).mode)
        || !equalBytes(updated.subarray(at.offset, at.offset + at.length), item.replacement)) {
        throw unverified("The updated family type value could not be read back.");
      }
    }
  };
  verify(checkedType[0]!.values);
  if (checkedType[0] === checkedCurrent) verify(readStore(walker, verified, "FamilyBase.m_familyParams"));

  return ParameterWriter.planResult([ParameterWriter.recordEdit(partition, 102, familyId, updated)],
    atomBytes === null ? null : { path: "PartAtom", bytes: atomBytes });

  function planBuiltIn(field: BuiltInField, owner: Walk, data: Uint8Array): PlanResult | null {
    const supportedCategory = edit.parameterId === BigInt(BuiltInParameter.FIRE_RATING)
      ? familyCategory === OST_DOORS
      : familyCategory === OST_GENERIC_MODEL || (field.isIdentity
        && (familyCategory === OST_DOORS || familyCategory === OST_WINDOWS || familyCategory === OST_FURNITURE));
    if (!supportedCategory || integer(owner, "FamilyBase.m_inPlace") !== 0n) {
      throw unverified("This built-in field has not been verified for the family category.");
    }

    const { types: allTypes, current: activeType } = readTypes(walker, owner);
    const target = findType(allTypes, edit.typeName);
    // Revit also copies the last assigned identity value to the unnamed door or window type.
    const unnamedType = field.isIdentity && (familyCategory === OST_DOORS || familyCategory === OST_WINDOWS)
      ? singleOrDefault(allTypes.filter((type) => type.name === " ")) : null;
    const currentValues = readStore(walker, owner, "FamilyBase.m_familyParams");
    const activeCopy = findRow(currentValues, edit.parameterId, 0, false);
    const rows = new Map<FamilyType, NamedValue | null>(allTypes.map((t) => [t, findRow(t.values, edit.parameterId, 0, false)]));
    const first = activeCopy === null;
    if ((first && field.quantity === UnitType.UT_Length) || [...rows.values()].some((row) => (row === null) !== first)) {
      throw unverified("The built-in parameter's family value stores could not be verified.");
    }

    const storageType = field.storage;
    if (!first) {
      if ([...rows.values(), activeCopy].some((row) => row === null || row.fields[5]!.integer !== 0n
        || (storageType !== StorageType.ElementId && row.fields[3]!.integer !== -1n)
        || (storageType !== StorageType.Double && row.fields[2]!.real !== 0)
        || (storageType !== StorageType.String && row.fields[0]!.text !== ""))) {
        throw unverified("The built-in family parameter has an unverified value layout.");
      }
      const copy = location(activeCopy!, storageType, idWidth);
      const saved = location(rows.get(activeType)!, storageType, idWidth);
      if (copy.offset === saved.offset
        || !equalBytes(data.subarray(copy.offset, copy.offset + copy.length), data.subarray(saved.offset, saved.offset + saved.length))) {
        throw unverified("The active type and the current family parameter value disagree.");
      }
    }

    const targetRow = rows.get(target) ?? null;
    const old: Capture | null = targetRow === null ? null : targetRow.value(storageType);
    let newText = edit.value!;
    let encoded: Uint8Array;
    if (storageType === StorageType.ElementId) {
      const { id: imageId, name } = readImageAssignment(newText);
      newText = name;
      encoded = UserParameterWriter.encodeElementId(imageId, idWidth);
    } else if (field.quantity === UnitType.UT_Length) {
      const value = ParameterMeasurement.parse(UnitType.UT_Length, newText);
      if (value === null) {
        throw new RvtWriteRefused("invalid-parameter-value", "Default Elevation requires a finite length with a unit, such as 300 mm.");
      }
      encoded = encodeDouble(value);
    } else {
      encoded = storageType === StorageType.Double ? encodeCost(newText) : encodeText(newText);
    }
    // Same refusal as the project and loaded-family Cost edits: Revit may suppress a change this small.
    if (field.quantity === UnitType.UT_Currency && old !== null) {
      ParameterFormulaEvaluator.verifyStableChange(old.real, readDouble(encoded, 0));
    }
    let format: ParameterMeasurement.DisplayValue | null = null;
    if (field.quantity !== null) {
      const document = readWideDocument();
      const displayUnits = document ? units.get(document.unitsElemId) : undefined;
      if (displayUnits) format = ParameterMeasurement.display(field.quantity, walker, displayUnits, old?.real ?? 0, readDouble(encoded, 0));
    }
    if (storageType === StorageType.Double && format === null) {
      throw unverified("The family display format for this built-in parameter could not be verified.");
    }

    let oldText: string | null;
    if (storageType === StorageType.ElementId && old !== null) {
      oldText = readName(walker, images, old.integer);
      if (oldText === null) throw unverified("The family references an image whose imported value could not be verified.");
    } else {
      oldText = old?.text ?? null;
    }
    const [defaultBytes, defaultText]: [Uint8Array, string] = storageType === StorageType.ElementId
      ? [UserParameterWriter.encodeElementId(-1n, idWidth), NONE_NAME]
      : storageType === StorageType.Double ? [new Uint8Array(8), format!.currencyZero] : [new Uint8Array(4), ""];
    const updates = (type: FamilyType): boolean => type.name === target.name || type.name === unnamedType?.name;
    const builtInAtom = editBuiltInPartAtom(root, pending, field, allTypes, target, unnamedType, first, oldText, newText, defaultText, format);
    let revised = data;
    if (first) {
      verifyNamedParamLayout(formats, walker);
      const defaultRow = encodeNamedParam(edit.parameterId, storageType, idWidth, defaultBytes);
      const assignedRow = encodeNamedParam(edit.parameterId, storageType, idWidth, encoded);
      const stores = [...allTypes.map((t) => ({ store: t.values, assigned: updates(t) })), { store: currentValues, assigned: updates(activeType) }];
      for (const { store, assigned } of stableDescending(stores, (s) => s.store.countOffset)) {
        revised = LoadedFamilyParameterWriter.insertNamedParam(revised, store, assigned ? assignedRow : defaultRow);
      }
    } else {
      const locationsToEdit = allTypes.filter(updates).map((t) => location(rows.get(t)!, storageType, idWidth));
      if (updates(activeType)) locationsToEdit.push(location(activeCopy!, storageType, idWidth));
      for (const at of stableDescending(locationsToEdit, (l) => l.offset)) {
        if (!equalBytes(revised.subarray(at.offset, at.offset + at.length), encoded)) revised = replaceValue(revised, at.offset, at.length, encoded);
      }
    }

    const readBack = walker.run(revised, 0, revised.length, familyClass);
    const { types: verifiedTypes, current: verifiedCurrent } = readTypes(walker, readBack);
    if (verifiedCurrent.name !== activeType.name || verifiedTypes.length !== allTypes.length
      || verifiedTypes.some((type, index) => type.name !== allTypes[index]!.name)) {
      throw unverified("The edited family record changed the type table.");
    }
    const verifyValue = (store: FamilyStore, assigned: boolean): void => {
      const at = location(findRow(store, edit.parameterId, 0)!, storageType, idWidth);
      if (!equalBytes(revised.subarray(at.offset, at.offset + at.length), assigned ? encoded : defaultBytes)) {
        throw unverified("The built-in family parameter could not be read back.");
      }
    };
    for (const type of verifiedTypes.filter((t) => first || updates(t))) verifyValue(type.values, updates(type));
    if (first || updates(activeType)) verifyValue(readStore(walker, readBack, "FamilyBase.m_familyParams"), updates(activeType));

    return revised === data && builtInAtom === null ? null
      : ParameterWriter.planResult(revised === data ? [] : [ParameterWriter.recordEdit(partition, 102, familyId!, revised)],
        builtInAtom === null ? null : { path: "PartAtom", bytes: builtInAtom });
  }
}

function findType(types: FamilyType[], name: string): FamilyType {
  const found = types.filter((t) => t.name === name);
  if (found.length > 1) throw new Error("Sequence contains more than one matching element");
  if (found.length === 0) throw new RvtWriteRefused("missing-family-type", `The family has no unique type named '${name}'.`);
  return found[0]!;
}

function hasExactConstraintReferences(family: Walk, slot: number): boolean {
  const a = integer(family, "FamDimConstrMgrImpl.m_paramExprs#", slot);
  const b = integer(family, "FamDimConstrMgrImpl.m_additionalParamExprs#", slot);
  const expressionCount = a === null || b === null ? null : a + b;
  const counts = family.captures.filter((c) => c.queueIndex === slot && c.key === "ParamExpr.m_entries#");
  return expressionCount === BigInt(counts.length) && counts.reduce((sum, c) => sum + c.integer, 0n) === BigInt(family.captures.filter((c) =>
    c.queueIndex === slot && c.key === "ParamExprEntry.m_paramId" && c.kind === CaptureKind.Integer).length);
}

function verifyNamedParamLayout(formats: FormatsSchema, walker: WideBlockWalker): void {
  const tag = formats.idOf("NamedParam");
  const row = tag === null ? undefined : walker.class(tag);
  const fields = row?.base === 0 ? row.fields.filter((f) => f.stored) : [];
  const expected: [string, number, readonly number[]][] = [
    ["m_str", 8, [0, 0x60]], ["m_oExpression", 14, [1]], ["m_value", 7, [0]], ["m_elemId", 14, [0]],
    ["m_paramId", 14, [0]], ["m_int", 4, [0]], ["m_instance", 1, [0]], ["m_reporting", 1, [0]],
  ];
  const idTag = fields[3]?.ref ?? null;
  const paramTag = fields[4]?.ref ?? null;
  if (!row || row.base !== 0 || fields.length !== expected.length
    || fields.some((f, i) => f.name !== expected[i]![0] || f.type !== expected[i]![1] || !expected[i]![2].includes(f.mods))
    || idTag === null || paramTag === null || idTag !== paramTag || walker.class(idTag)?.name !== "ElementId") {
    throw unverified("The built-in family parameter row layout could not be verified.");
  }
}

function encodeNamedParam(id: bigint, storage: StorageType, idWidth: number, value: Uint8Array): Uint8Array {
  const parts: Uint8Array[] = [];
  const u32 = (n: number) => {
    const out = new Uint8Array(4);
    new DataView(out.buffer).setUint32(0, n >>> 0, true);
    return out;
  };
  parts.push(storage === StorageType.String ? value : u32(0));
  parts.push(u32(0));
  parts.push(storage === StorageType.Double ? value : new Uint8Array(8));
  parts.push(storage === StorageType.ElementId ? value : UserParameterWriter.encodeElementId(-1n, idWidth));
  parts.push(UserParameterWriter.encodeElementId(id, idWidth));
  parts.push(u32(0));
  parts.push(new Uint8Array([0, 0]));
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function readTypes(walker: WideBlockWalker, family: Walk): { types: FamilyType[]; current: FamilyType } {
  const { types, current } = FamilyTypeTable.read(walker, family);
  // A family without types has no value this writer could set.
  if (current < 0) throw unverified("The family type names or current type could not be verified.");
  return { types, current: types[current]! };
}

function editBuiltInPartAtom(root: RvtRoot, pending: Pending, field: BuiltInField, types: FamilyType[], selected: FamilyType,
  unnamedType: FamilyType | null, first: boolean, before: string | null, text: string, defaultText: string,
  display: ParameterMeasurement.DisplayValue | null): Uint8Array | null {
  const document = readPartAtom(root, pending);
  if (unnamedType !== null && typeParts(document).some((part) => elementText(part.element(atom("title"))) === unnamedType.name)) {
    throw unverified("The unnamed family type has an unverified PartAtom entry.");
  }
  let changed = false;
  for (const type of types.filter((t) => t === selected || (first && t !== unnamedType))) {
    const part = findPart(document, type.name);
    const matches = part.elements(atom(field.name)).filter((node) => node.attribute("type") === "system");
    if (matches.length > 1) throw unverified("The built-in family metadata entry is ambiguous.");
    let entry = matches[0] ?? null;
    const expected = !first && (display !== null || (before !== null && before.length > 0));
    const unit = entry?.attribute("units") ?? null;
    const entryDisplay = entry === null ? display : display?.forStoredUnit(unit) ?? null;
    if (expected !== (entry !== null)
      || (entry !== null && (entry.hasElements || entry.attribute("typeOfParameter") !== field.type
        || entry.attribute("displayName") !== field.displayName || !(entryDisplay?.matchesUnit(unit) ?? unit === null)
        || !(entryDisplay?.matches(entry.value) ?? entry.value === before)))) {
      throw unverified("The stored built-in value and family metadata disagree.");
    }

    const after = type === selected ? entryDisplay?.after ?? text : defaultText;
    if (entry === null) {
      if (after.length === 0) continue;
      entry = new XElement(atom(field.name));
      if (field.displayName !== null) entry.setAttributeValue("displayName", field.displayName);
      entry.setAttributeValue("type", "system");
      entry.setAttributeValue("typeOfParameter", field.type);
      if (display !== null && display.unit !== null) entry.setAttributeValue("units", display.unit);
      entry.value = after;
      part.add(entry);
    } else if (after.length === 0) {
      entry.remove();
    } else if (entry.value !== after) {
      entry.value = after;
    } else {
      continue;
    }
    changed = true;
  }
  return changed ? serializePartAtom(document) : null;
}

/** `(string?)element`: the element's value, or null for no element. */
function elementText(element: XElement | null): string | null {
  return element === null ? null : element.value;
}

function findPart(document: XDocument, typeName: string): XElement {
  const parts = typeParts(document).filter((part) => elementText(part.element(atom("title"))) === typeName);
  if (parts.length !== 1) throw unverified("The family metadata does not identify the requested type uniquely.");
  return parts[0]!;
}

function typeParts(document: XDocument): XElement[] {
  return elementsOf(elementsOf(document.elements(atom("entry")), partAtom("family")), partAtom("part"));
}

function readPartAtom(root: RvtRoot, pending: Pending): XDocument {
  const stream = pending.openMetadata(root, "PartAtom");
  if (stream === null) throw unverified("The family metadata stream is missing.");
  try {
    return loadXDocument(stream);
  } catch (error) {
    if (error instanceof XmlError) throw new RvtWriteRefused("unverified-parameter-storage", "The family metadata stream could not be decoded.");
    throw error;
  }
}

function updateFamilyTypePartAtom(metadata: XDocument, part: XElement, definition: FamilyDefinition, ownerCategory: bigint | null,
  before: string | null, after: string | null): boolean {
  const captions = definition.walk.captures.filter((c) => c.queueIndex === definition.slot && c.key === "ParamDef.m_caption");
  const visible = integer(definition.walk, "ParamDef.m_userVisible", definition.slot);
  if (captions.length !== 1 || !captions[0]!.text || visible === null || (visible !== 0n && visible !== 1n)) {
    throw unverified("The family type parameter name or visibility could not be verified.");
  }
  const caption = captions[0]!.text;
  const entries = (entry: XElement): XElement[] => entry.elements().filter((node) => matchesPartAtomParameter(node, caption, definition.sharedGuid));

  const matches = entries(part);
  if (definition.mode !== 0 || visible === 0n) {
    if (matches.length > 0) throw unverified("The family type parameter has an unexpected metadata entry.");
    return false;
  }

  const prefix = "Family type: ";
  const labels = [...new Set(typeParts(metadata).flatMap(entries).map((e) => e.attribute("typeOfParameter")))];
  const single = labels.length === 1 ? labels[0]! : null;
  let type = single !== null && single.startsWith(prefix) && single.length > prefix.length ? single : null;
  if (labels.length > 0 && type === null) throw unverified("The family type parameter metadata uses an unverified category label.");

  if (before !== null) {
    if (matches.length !== 1 || matches[0]!.hasElements || matches[0]!.attribute("units") !== null || matches[0]!.value !== before) {
      throw unverified("The stored family type reference and family metadata disagree.");
    }
    const target = matches[0]!;
    if (before === after) return false;
    if (after === null) target.remove();
    else target.value = after;
    return true;
  }

  if (matches.length > 0) throw unverified("The unset family type reference has an unexpected metadata entry.");
  if (after === null) return false;
  if (type === null && ownerCategory !== null && ownerCategory >= -0x80000000n && ownerCategory < 0n) {
    const ownerLabel = tryGetCategoryName(Number(ownerCategory));
    const root = metadata.root;
    const groupings = root === null ? null : root.elements(atom("category"))
      .filter((e) => elementText(e.element(atom("scheme"))) === "adsk:revit:grouping")
      .map((e) => elementText(e.element(atom("term"))));
    const targetCategory = integer(definition.walk, "ParamDefFamType.m_categoryId", definition.slot);
    if (ownerLabel !== null && groupings !== null && groupings.length === 1 && groupings[0] === ownerLabel
      && targetCategory !== null && targetCategory >= -0x80000000n && targetCategory < 0n) {
      const targetLabel = tryGetCategoryName(Number(targetCategory));
      if (targetLabel !== null) type = prefix + targetLabel;
    }
  }
  if (type === null) throw unverified("The family type parameter metadata category label could not be verified.");

  part.add(createPartAtomEntry(caption, definition.sharedGuid, type, after));
  return true;
}

const WHITE = "[\\t\\n\\v\\f\\r ]*";
const INT32 = new RegExp(`^${WHITE}([+-]?)([0-9]+)${WHITE}$`);

/** `int.TryParse(text, NumberStyles.Integer, CultureInfo.InvariantCulture)`. */
function tryParseInt32(text: string): bigint | null {
  const match = INT32.exec(text);
  if (!match) return null;
  const value = (match[1] === "-" ? -1n : 1n) * BigInt(match[2]!);
  return value >= -0x80000000n && value <= 0x7fffffffn ? value : null;
}

function updatePartAtom(part: XElement, definition: Walk, slot: number, sharedGuid: string | null, mode: number, storage: StorageType,
  original: Capture, replacement: Uint8Array, text: string | null, display: ParameterMeasurement.DisplayValue | null,
  reference: ReferenceNames): boolean {
  const captions = definition.captures.filter((c) => c.queueIndex === slot && c.key === "ParamDef.m_caption");
  if (captions.length !== 1 || !captions[0]!.text) throw unverified("The parameter name could not be verified.");
  const caption = captions[0]!.text;
  const matches = part.elements().filter((node) => matchesPartAtomParameter(node, caption, sharedGuid));
  if (matches.length === 0) {
    if (reference.type === "Image") throw unverified("The custom image has no verified family metadata entry.");
    if (mode !== 0 || storage !== StorageType.String || original.text !== "" || text === null || text.length === 0
      || integer(definition, "ParamDef.m_userVisible", slot) !== 1n) return false;

    part.add(createPartAtomEntry(caption, sharedGuid, "Text", text));
    return true;
  }
  if (mode !== 0 || matches.length !== 1 || matches[0]!.hasElements) throw unverified("The parameter's family metadata is outside the verified layout.");
  const target = matches[0]!;
  const unit = target.attribute("units");
  display = display?.forStoredUnit(unit) ?? null;
  if (!(display?.matchesUnit(unit) ?? unit === null)) throw unverified("The parameter's family metadata is outside the verified layout.");

  const before = target.value;
  const type = target.attribute("typeOfParameter");
  let after: string;
  let matchesValue: boolean;
  if (storage === StorageType.String && type === "Text") {
    matchesValue = before === original.text;
    after = text ?? "";
  } else if (storage === StorageType.Integer && type === "Integer") {
    const parsed = tryParseInt32(before);
    matchesValue = parsed !== null && parsed === original.integer;
    after = String(readInt32(replacement));
  } else if (storage === StorageType.Integer && type === "Yes/No") {
    matchesValue = (before === "Yes" || before === "No") && (before === "Yes" ? 1n : 0n) === original.integer;
    after = readInt32(replacement) === 0 ? "No" : "Yes";
  } else if (storage === StorageType.Double && type === "Number" && display === null) {
    const number = tryParseDouble(before, INVARIANT);
    matchesValue = number !== null && number === original.real;
    const plain = ParameterMeasurement.plainNumber(readDouble(replacement, 0), INVARIANT);
    if (plain === null) throw unverified("The family metadata text of this Number value has not been verified.");
    after = plain;
  } else if (storage === StorageType.Double && type !== null && display !== null && type === display.type) {
    matchesValue = display.matches(before);
    after = display.after;
  } else if (storage === StorageType.ElementId && type !== null && reference.type === type && reference.after !== null) {
    matchesValue = before === reference.before;
    after = reference.after;
  } else {
    throw unverified("The parameter's family metadata uses an unverified value format.");
  }
  if (!matchesValue) throw unverified("The stored parameter value and family metadata disagree.");
  if (storage === StorageType.String && after.length === 0) {
    target.remove();
  } else {
    if (after === before) return false;
    target.value = after;
  }
  return true;
}

// Revit writes displayName only when the element name differs from the caption, so a single-word caption
// such as Height has no attribute and is identified by its element name.
function matchesPartAtomParameter(entry: XElement, caption: string, sharedGuid: string | null): boolean {
  if (sharedGuid !== null) {
    const id = entry.attribute("id");
    return entry.attribute("type") === "shared" && id !== null && parseGuid(id) === sharedGuid;
  }
  return entry.attribute("type") === "custom"
    && (entry.attribute("displayName") ?? (entry.name.ns === ATOM ? entry.name.local : null)) === caption;
}

function createPartAtomEntry(caption: string, sharedGuid: string | null, type: string, value: string): XElement {
  const entry = new XElement(atom(partAtomParameterName(caption)));
  entry.attributes.push(new XAttribute(null, "displayName", "", caption));
  entry.attributes.push(new XAttribute(null, "type", "", sharedGuid !== null ? "shared" : "custom"));
  if (sharedGuid !== null) entry.attributes.push(new XAttribute(null, "id", "", sharedGuid));
  entry.attributes.push(new XAttribute(null, "typeOfParameter", "", type));
  entry.add(new XText(value));
  return entry;
}

const LETTER_OR_DIGIT = /^[\p{L}\p{Nd}]$/u;
const LETTER = /^\p{L}$/u;

function partAtomParameterName(caption: string): string {
  let name = "";
  for (let i = 0; i < caption.length; i += 1) {
    const c = caption[i]!;
    name += LETTER_OR_DIGIT.test(c) || c === "_" || c === "." ? c : "_";
  }
  return name[0] !== "_" && !LETTER.test(name[0]!) ? "_" + name : name;
}

function readSharedGuid(root: RvtRoot, formats: FormatsSchema, parameter: ElemTableLayout.ElemTableRow, definition: Walk, slot: number): string {
  const key = definition.captures.filter((c) => c.atRoot && c.key === "ParamElemExternal.m_externalParamKey");
  const forge = definition.captures.filter((c) => c.queueIndex === slot && c.key === "ParamDef.m_typeId");
  const typeId = forge.length === 1 ? forge[0]!.text : null;
  const forgeGuid = sharedTypeGuid(typeId);
  const guid = key.length === 1 && key[0]!.text !== null ? parseGuid(key[0]!.text) : null;
  if (guid !== null && guid !== EMPTY_GUID) {
    if (forge.length !== 0 && forgeGuid !== guid && !matchesLocalSharedElement(root, formats, parameter, typeId)) {
      throw unverified("The shared family parameter GUID and Forge type ID disagree.");
    }
    return guid;
  }
  if (key.length === 0 && forgeGuid !== null && forgeGuid !== EMPTY_GUID) return forgeGuid;
  throw unverified("The shared family parameter GUID could not be verified.");
}

function sharedTypeGuid(typeId: string | null): string | null {
  if (typeId === null || !typeId.startsWith(LOCAL_SHARED_PREFIX)) return parseGuidFromForgeId(typeId);
  const value = typeId.slice(LOCAL_SHARED_PREFIX.length);
  return value.length === 38 && (value.slice(32) === "-1.0.0" || value.slice(32) === "-2.0.0") && /^[0-9a-fA-F]{32}$/.test(value.slice(0, 32))
    ? parseGuid(value.slice(0, 32)) : null;
}

/** `BipHelpers.ParseGuidFromForgeId`. */
function parseGuidFromForgeId(forgeId: string | null): string | null {
  if (forgeId === null) return null;
  const colon = forgeId.lastIndexOf(".-1:");
  if (colon < 0) return null;
  const start = colon + 4;
  if (start >= forgeId.length) return null;
  if (start + 36 <= forgeId.length) {
    const guid = parseGuid(forgeId.slice(start, start + 36));
    if (guid !== null) return guid;
  }
  if (start + 32 <= forgeId.length) {
    const guid = parseGuid(forgeId.slice(start, start + 32));
    if (guid !== null) return guid;
  }
  return null;
}

function matchesLocalSharedElement(root: RvtRoot, formats: FormatsSchema, parameter: ElemTableLayout.ElemTableRow, typeId: string | null): boolean {
  // Revit 2023 uses the definition element's compact UniqueId here, while PartAtom still uses its shared GUID.
  if (typeId === null || !typeId.startsWith(LOCAL_SHARED_PREFIX) || typeId.length !== LOCAL_SHARED_PREFIX.length + 46
    || !typeId.endsWith("-1.0.0") || parameter.originalId < 0n || parameter.originalId > 0xffffffffn) return false;
  const history = readPagedGzipStream(root, "Global", "History");
  if (history === null) return false;
  const episodes = parseEpisodeGuids(history, formats);
  const episode = episodeGuid(parameter.creationDate, episodes.guids, episodes.x);
  return episode !== null && typeId.slice(LOCAL_SHARED_PREFIX.length, LOCAL_SHARED_PREFIX.length + 40).toLowerCase()
    === episode.replaceAll("-", "") + parameter.originalId.toString(16).padStart(8, "0");
}

/** `RvtFileReader.ParseEpisodeGuids` for one decoded Global/History stream and the file's own schema. */
function parseEpisodeGuids(chunk: Uint8Array, formats: FormatsSchema): { guids: string[]; x: number | null } {
  const documentHistory = formats.idOf("DocumentHistory");
  if (documentHistory === null) return { guids: [], x: null };
  const signature = [documentHistory & 0xff, (documentHistory >> 8) & 0xff, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00];
  if (chunk.length < signature.length || signature.some((b, i) => chunk[i] !== b)) return { guids: [], x: null };
  if (chunk.length < 102 + 4) return { guids: [], x: null };
  const view = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  const base = 110 + 4 * view.getUint32(102, true);
  if (base > chunk.length) return { guids: [], x: null };
  const guids: string[] = [];
  for (let off = base; off + 16 <= chunk.length; off += 17) guids.push(guidString(chunk.subarray(off, off + 16)));
  return guids.length > 0 ? { guids, x: view.getUint32(base - 4, true) } : { guids: [], x: null };
}

/** `ElementExportIds.EpisodeGuid`. */
function episodeGuid(creationDate: number, episodes: string[], count: number | null): string | null {
  if (count === null || count !== episodes.length) return null;
  const index = count - 1 - creationDate;
  if (index < 0 || index >= count) return null;
  return parseGuid(episodes[index]!);
}

const EMPTY_GUID = "00000000-0000-0000-0000-000000000000";
const HEX = "[0-9a-fA-F]";
const GUID_D = new RegExp(`^(${HEX}{8})-(${HEX}{4})-(${HEX}{4})-(${HEX}{4})-(${HEX}{12})$`);
const GUID_N = new RegExp(`^${HEX}{32}$`);
const GUID_X = new RegExp(`^\\{0[xX](${HEX}{1,8}),0[xX](${HEX}{1,4}),0[xX](${HEX}{1,4}),\\{((?:0[xX]${HEX}{1,2},){7}0[xX]${HEX}{1,2})\\}\\}$`);

/** `Guid.TryParse`: the D, N, B, P and X formats with surrounding white space; the lower-case D form, or null. */
function parseGuid(text: string): string | null {
  const s = text.replace(/^[\s\u0085]+|[\s\u0085]+$/g, "");
  let hex: string | null = null;
  const inner = (s.startsWith("{") && s.endsWith("}")) || (s.startsWith("(") && s.endsWith(")")) ? s.slice(1, -1) : null;
  const d = GUID_D.exec(s) ?? (inner !== null ? GUID_D.exec(inner) : null);
  if (d) hex = d.slice(1).join("");
  else if (GUID_N.test(s)) hex = s;
  else {
    const x = GUID_X.exec(s.replace(/\s+/g, ""));
    if (x && s.startsWith("{")) {
      hex = x[1]!.padStart(8, "0") + x[2]!.padStart(4, "0") + x[3]!.padStart(4, "0")
        + x[4]!.split(",").map((b) => b.slice(2).padStart(2, "0")).join("");
    }
  }
  if (hex === null) return null;
  const h = hex.toLowerCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function serializePartAtom(document: XDocument): Uint8Array {
  return saveXDocument(document);
}

function singleOrDefault<T>(items: T[]): T | null {
  if (items.length > 1) throw new Error("Sequence contains more than one matching element");
  return items[0] ?? null;
}

/** `OrderByDescending`: stable, so equal keys keep their order. */
function stableDescending<T>(items: T[], key: (item: T) => number): T[] {
  return items.map((item, index) => ({ item, index })).sort((a, b) => key(b.item) - key(a.item) || a.index - b.index).map((p) => p.item);
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

function readDouble(bytes: Uint8Array, offset: number): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getFloat64(offset, true);
}

function readInt32(bytes: Uint8Array): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getInt32(0, true);
}
