/**
 * A project family type that a family-type parameter may refer to, with the
 * families it depends on. Ports `src/RvtIO/Writing/ProjectFamilyReference.cs`
 * (MIT, copyright (c) 2026 mahach666; see THIRD-PARTY-NOTICES.md).
 */

import type { PartitionTags } from "../partition-stream.ts";
import * as LoadedFamilyParameterWriter from "./loaded-family-parameter-writer.ts";
import * as ParameterWriter from "./parameter-writer.ts";
import type { RvtRoot } from "./root.ts";
import type { SchemaDocument } from "./tf-schema.ts";
import { captureKey, integer, rootName } from "./user-parameter-writer.ts";
import { CaptureKind, WideBlockWalker, type Walk } from "./wide-block-walker.ts";

const EXTERNAL_IDS = "FamilyDocument.m_big2SmallMap2";
const OWNED_IDS = "ElementIdIndexPairSet.m_data";

const QUALIFIED = new Set([
  "FamilyBase.m_oFamDoc", "FamilyBase.m_familyIds", "FamilyBase.m_bShared", "FamilyDocument.m_big2SmallMap2",
  "ElementIdIndexPairSet.m_data", "std::pair< ElementId, ForeignElemRef >.first", "ElementIdPlusIndex.m_elementId",
]);

const IGNORED_REFERENCE_CLASSES = new Set([
  "CategoryElem", "GStyleElem", "FontElem", "LeaderStyle", "DimensionStyle", "TextNoteAttributes", "TagNoteAttributes",
  "MaterialElem", "CoverType", "ParamElemFamily", "ParamElemExternal",
]);

const unverifiedTarget = () =>
  ParameterWriter.unverified("The project family type target or its family dependencies could not be verified.");

export class ProjectFamilyReference {
  readonly familyId: bigint;
  readonly category: bigint;
  readonly dependencies: ReadonlySet<bigint>;
  readonly sharedNestedOwner: bigint | null;

  constructor(familyId: bigint, category: bigint, dependencies: ReadonlySet<bigint>, sharedNestedOwner: bigint | null) {
    this.familyId = familyId;
    this.category = category;
    this.dependencies = dependencies;
    this.sharedNestedOwner = sharedNestedOwner;
  }

  static read(
    root: RvtRoot, tags: PartitionTags, idWidth: number, schema: SchemaDocument, elementIds: ReadonlySet<bigint>, id: bigint,
    familyId: bigint, pending: ParameterWriter.Pending, referringType: bigint | null = null, inspectDependencies = true,
  ): ProjectFamilyReference {
    const walker = new WideBlockWalker(schema, (c, f) => {
      if ((c.name === "Element" && f.name === "m_id") ||
        (c.name === "ElementHeader" && (f.name === "m_designOptionId" || f.name === "m_categroryId"))) return f.name;
      const qualified = `${c.name}.${f.name}`;
      if (QUALIFIED.has(qualified)) return qualified;
      return LoadedFamilyParameterWriter.captureKey(c, f) ?? captureKey(c, f);
    }, ["ForgeTypeId"]);
    const classes = new Map<bigint, string | null>();
    const familyRecords = new Map<bigint, Uint8Array>();
    const nestedTypeRecords = new Map<bigint, Uint8Array>();
    const familySymbols = new Map<bigint, bigint[]>();
    const symbolFamilies = new Map<bigint, bigint>();
    const dependencies = new Set<bigint>();
    const familiesToRead: bigint[] = [];
    const mappedProxies = new Set<bigint>();
    let ownedProxies: Set<bigint> | null = null;
    let sharedNestedOwner: bigint | null = null;
    let category: bigint | null = null;
    let sawHeader = false;

    const tagOf = (body: Uint8Array) => (body.length >= 2 ? body[0]! | (body[1]! << 8) : -1);
    const walkOf = (body: Uint8Array, tag: number, rootOnly = false): Walk => walker.run(body, 0, body.length, tag, { rootOnly });

    ParameterWriter.scanPartitions(root, tags, idWidth, (_, record) => {
      const owner = record.owner;
      if (record.block !== 0 || !elementIds.has(owner)) return;
      const tag = tagOf(record.body);
      if (record.channel === 101 && owner === id) {
        if (sawHeader || walker.class(tag)?.name !== "ElementHeader") throw unverifiedTarget();
        sawHeader = true;
        const header = walkOf(record.body, tag, true);
        if (!header.rootRead || integer(header, "m_designOptionId") !== -1n) throw unverifiedTarget();
        category = integer(header, "m_categroryId");
      }
      if (record.channel !== 102 || (!inspectDependencies && owner !== id && owner !== familyId)) return;
      const name = walker.class(tag)?.name ?? null;
      if (classes.has(owner)) classes.set(owner, null);
      else classes.set(owner, name);
      if (name === "Family" && classes.get(owner) !== null) {
        if (familyRecords.has(owner)) throw new Error("An item with the same key has already been added.");
        familyRecords.set(owner, record.body);
      }
      if (referringType !== null && name === "NestedFamSymRefElem" && classes.get(owner) !== null) {
        if (nestedTypeRecords.has(owner)) throw new Error("An item with the same key has already been added.");
        nestedTypeRecords.set(owner, record.body);
      }
      if (!walker.isA(tag, "FamilySymbol")) return;
      const symbol = walkOf(record.body, tag, true);
      const owningFamily = symbol.rootRead && integer(symbol, "m_id") === owner ? integer(symbol, "FamilySymbol.m_familyId") : null;
      if (owningFamily === null || owningFamily <= 0n) throw unverifiedTarget();
      let symbols = familySymbols.get(owningFamily);
      if (!symbols) familySymbols.set(owningFamily, (symbols = []));
      symbols.push(owner);
      if (!symbolFamilies.has(owner)) symbolFamilies.set(owner, owningFamily);
    }, pending);

    const targetCategory = category as bigint | null;
    if ((classes.get(id) ?? null) !== "FamilySymbol" || symbolFamilies.get(id) !== familyId || targetCategory === null || targetCategory >= -1n) {
      throw unverifiedTarget();
    }

    const readFamily = (owner: bigint): { walk: Walk; symbols: bigint[] } => {
      const bytes = familyRecords.get(owner);
      const symbols = familySymbols.get(owner);
      if ((classes.get(owner) ?? null) !== "Family" || !bytes || !symbols || symbols.some((symbol) => (classes.get(symbol) ?? null) === null)) {
        throw unverifiedTarget();
      }
      const family = walker.run(bytes, 0, bytes.length, tagOf(bytes));
      const familyCategory = integer(family, "FamilyBase.m_categoryId");
      if (!family.exact || family.emptyEntityAt >= 0 || integer(family, "m_id") !== owner || integer(family, "FamilyBase.m_inPlace") !== 0n ||
        familyCategory === null || familyCategory >= -1n || (owner === familyId && familyCategory !== targetCategory)) {
        throw unverifiedTarget();
      }
      return { walk: family, symbols };
    };

    // A verified shared project binding stores the ID on the element, outside the family declaration.
    if (!inspectDependencies) {
      readFamily(familyId);
      return new ProjectFamilyReference(familyId, targetCategory, dependencies, null);
    }

    const enqueueFamily = (family: bigint) => {
      if (dependencies.has(family)) return;
      dependencies.add(family);
      familiesToRead.push(family);
    };
    const followReference = (reference: bigint) => {
      const name = classes.get(reference) ?? null;
      if (name !== null && IGNORED_REFERENCE_CLASSES.has(name)) return;
      if (name === "Family") enqueueFamily(reference);
      else if (name !== null && symbolFamilies.has(reference)) enqueueFamily(symbolFamilies.get(reference)!);
      else throw unverifiedTarget();
    };
    const addValueReferences = (walk: Walk, owner: bigint, owningFamily: bigint) => {
      if (!walk.exact || walk.emptyEntityAt >= 0 || integer(walk, "m_id") !== owner) throw unverifiedTarget();
      for (const capture of walk.captures) {
        if (!((capture.declaringClass === "NamedParam" && capture.field === "m_elemId") ||
          (capture.declaringClass === "ParamValueElementId" && capture.field === "m_value"))) continue;
        if (capture.kind !== CaptureKind.Integer) throw unverifiedTarget();
        if (capture.integer > 0n && (owningFamily !== sharedNestedOwner || ownedProxies?.has(capture.integer) !== true)) {
          followReference(capture.integer);
        }
      }
    };
    const readMappedReferences = (walk: Walk, pointer: string, targetClass: string, array: string, field: string): Set<bigint> => {
      const pointers = walk.captures.filter((c) => c.atRoot && c.key === pointer);
      const p = pointers.length === 1 ? pointers[0]! : null;
      if (!p || p.kind !== CaptureKind.PointerClass || p.integer <= 0n || p.queuePosition < 0) throw unverifiedTarget();
      const slot = p.queuePosition;
      if (slot >= walk.queue.length || BigInt(walk.queue[slot]!) !== p.integer || walker.class(walk.queue[slot]!)?.name !== targetClass) {
        throw unverifiedTarget();
      }
      const entries = walk.captures.filter((c) => c.queueIndex === slot && c.key === field);
      const ids = new Set(entries.map((c) => c.integer));
      if (integer(walk, array + "#", slot) !== BigInt(entries.length) ||
        entries.some((c) => c.kind !== CaptureKind.Integer || c.integer <= 0n) || ids.size !== entries.length) {
        throw unverifiedTarget();
      }
      return ids;
    };
    const verifyNestedProxy = (reference: bigint): boolean => {
      const record = nestedTypeRecords.get(reference);
      if (!record) return false;
      const proxy = walker.run(record, 0, record.length, tagOf(record));
      const proxyCategory = integer(proxy, "NestedFamSymRefElem.m_categoryId");
      return proxy.exact && proxy.emptyEntityAt < 0 && integer(proxy, "m_id") === reference && proxyCategory !== null && proxyCategory < -1n &&
        rootName(proxy, "NestedFamSymRefElem.m_famName") !== null && rootName(proxy, "NestedFamSymRefElem.m_symName") !== null;
    };

    enqueueFamily(familyId);
    while (familiesToRead.length !== 0) {
      // Following mapped families first keeps their parameter stores in the same partition scan.
      const symbolsToRead = new Set<bigint>();
      while (familiesToRead.length !== 0) {
        const dependency = familiesToRead.shift()!;
        const { walk: family, symbols } = readFamily(dependency);
        const external = readMappedReferences(family, "FamilyBase.m_oFamDoc", "FamilyDocument", EXTERNAL_IDS,
          "std::pair< ElementId, ForeignElemRef >.first");
        const owned = readMappedReferences(family, "FamilyBase.m_familyIds", "ElementIdIndexPairSet", OWNED_IDS, "ElementIdPlusIndex.m_elementId");
        if (dependency === familyId && referringType !== null && (classes.get(referringType) ?? null) === "FamilySymbol") {
          const owner = symbolFamilies.get(referringType);
          if (owner !== undefined && owner !== familyId && external.has(owner) && external.has(referringType)) sharedNestedOwner = owner;
        }
        if (dependency === sharedNestedOwner) {
          if (integer(family, "FamilyBase.m_bShared") !== 1n) throw unverifiedTarget();
          // The container also maps the shared nested family's own private type proxies.
          ownedProxies = new Set([...owned].filter((reference) =>
            external.has(reference) && (classes.get(reference) ?? null) === "NestedFamSymRefElem"));
        }
        for (const reference of external) {
          if (sharedNestedOwner !== null && (dependency === familyId || dependency === sharedNestedOwner) &&
            (classes.get(reference) ?? null) === "NestedFamSymRefElem") {
            mappedProxies.add(reference);
          } else followReference(reference);
        }
        for (const reference of owned) {
          if (dependency !== sharedNestedOwner || (ownedProxies as Set<bigint> | null)?.has(reference) !== true) followReference(reference);
        }
        addValueReferences(family, dependency, dependency);
        for (const symbol of symbols) symbolsToRead.add(symbol);
      }

      ParameterWriter.scanPartitions(root, tags, idWidth, (_, record) => {
        const owner = record.owner;
        if (record.block !== 0 || record.channel !== 102 || !elementIds.has(owner)) return;
        const tag = tagOf(record.body);
        if (symbolsToRead.has(owner)) {
          addValueReferences(walkOf(record.body, tag), owner, symbolFamilies.get(owner)!);
          return;
        }
        if (!walker.isA(tag, "FamilyInstance")) return;
        const instance = walkOf(record.body, tag, true);
        const master = instance.rootRead && integer(instance, "m_id") === owner ? integer(instance, "FamilyInstance.m_masterSymbolId") : null;
        if (master === null) throw unverifiedTarget();
        if (symbolsToRead.has(master)) {
          if ((classes.get(owner) ?? null) === null) throw unverifiedTarget();
          addValueReferences(walkOf(record.body, tag), owner, symbolFamilies.get(master)!);
        }
      }, pending);
    }
    const proxies = ownedProxies as Set<bigint> | null;
    if (sharedNestedOwner !== null &&
      (proxies === null || [...mappedProxies].some((proxy) => !proxies.has(proxy)) || [...mappedProxies].some((proxy) => !verifyNestedProxy(proxy)))) {
      throw unverifiedTarget();
    }
    dependencies.delete(familyId);
    return new ProjectFamilyReference(familyId, targetCategory, dependencies, sharedNestedOwner);
  }
}
