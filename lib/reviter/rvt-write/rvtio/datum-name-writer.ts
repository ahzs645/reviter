/**
 * Level, grid and multi-segment grid names (`DATUM_TEXT`). Ports
 * `src/RvtIO/Writing/DatumNameWriter.cs` and `GridAxisReader.ReadChainMemberIds`
 * from `src/RvtIO/Parsing/GridAxisReader.cs` (MIT, copyright (c) 2026 mahach666;
 * see THIRD-PARTY-NOTICES.md).
 */

import type { PartitionTags } from "../partition-stream.ts";
import { RvtWriteRefused } from "../source.ts";
import { BuiltInCategory } from "./built-ins.ts";
import { dotnetTrim } from "./dotnet-number.ts";
import * as GlobalParameterWriter from "./global-parameter-writer.ts";
import * as ParameterWriter from "./parameter-writer.ts";
import type { RvtRoot } from "./root.ts";
import type { SchemaDocument } from "./tf-schema.ts";
import { integer } from "./user-parameter-writer.ts";
import { bodyTag, CaptureKind, ROOT_FIELD_KEY, WideBlockWalker, type Capture, type Walk } from "./wide-block-walker.ts";

const PLANE_NAME = "DatumPlane.m_text";
const CHAIN_NAME = "GridChain.commonText";
const CHAIN_MAP = "GridChain.m_curveTagToGridsInChain";
const CHAIN_ID = "GridChainMembershipCell.m_gridChainId";
const PROHIBITED_NAME_CHARACTERS = "{}[]|;<>?`~\\:\t\r\n\f\v";

/** `GridAxisReader.MembershipKey` and `GridAxisReader.MemberPair`. */
export const MEMBERSHIP_KEY = "Grid.m_pGridChainMembershipCell";
export const MEMBER_PAIR = "std::pair< int, ElementId >";

type Datum = { partition: number; cls: string; body: Uint8Array; tag: number; walk: Walk; name: Capture; chain: bigint | null };

export function plan(
  root: RvtRoot, tags: PartitionTags, idWidth: number, schema: SchemaDocument, elementIds: ReadonlySet<bigint>,
  edit: ParameterWriter.Edit, pending: ParameterWriter.Pending,
): ParameterWriter.PlanResult | null {
  const name = dotnetTrim(edit.value!);
  if (name.length === 0 || [...name].some((c) => PROHIBITED_NAME_CHARACTERS.includes(c))) {
    throw new RvtWriteRefused("invalid-parameter-value", "A datum name must be non-empty and contain no prohibited characters.");
  }

  const walker = new WideBlockWalker(schema, (type, field) => {
    const pair = `${type.name}.${field.name}`;
    if (pair === "Element.m_id" || pair === "ElementHeader.m_categroryId" || pair === "ElementHeader.m_designOptionId") return field.name;
    if (pair === "DatumPlane.m_text") return PLANE_NAME;
    if (pair === "GridChain.commonText") return CHAIN_NAME;
    if (pair === "GridChain.m_curveTagToGridsInChain") return CHAIN_MAP;
    if (pair === "Grid.m_pGridChainMembershipCell") return MEMBERSHIP_KEY;
    if (pair === "GridChainMembershipCell.m_gridChainId") return CHAIN_ID;
    return GlobalParameterWriter.captureKey(type, field);
  }, [MEMBER_PAIR], true);
  const datums = new Map<bigint, Datum>();
  const headers = new Map<bigint, { partition: number; category: bigint | null; option: bigint | null }>();
  const globals = new Set<bigint>();
  ParameterWriter.scanPartitions(root, tags, idWidth, (partition, record) => {
    const owner = record.owner;
    if (record.block !== 0 || !elementIds.has(owner) || record.body.length < 2) return;
    const tag = bodyTag(record.body);
    const cls = walker.class(tag)?.name;
    if (record.channel === 101 && cls === "ElementHeader") {
      const header = walker.run(record.body, 0, record.body.length, tag, { rootOnly: true });
      const category = integer(header, "m_categroryId");
      if (header.rootRead && (owner === edit.elementId || category === BigInt(BuiltInCategory.OST_Levels) ||
        category === BigInt(BuiltInCategory.OST_Grids) || category === BigInt(BuiltInCategory.OST_GridChains))) {
        if (headers.has(owner)) throw ParameterWriter.unverified("A datum has duplicate project headers.");
        headers.set(owner, { partition, category, option: integer(header, "m_designOptionId") });
      }
    }
    if (record.channel !== 102) return;
    if (cls === "ParamElemGlobal") {
      if (globals.has(owner)) throw ParameterWriter.unverified("A global parameter has duplicate project records.");
      globals.add(owner);
    }
    if (cls !== "Level" && cls !== "Grid" && cls !== "GridChain") return;

    const body = record.body;
    const walk = walker.run(body, 0, body.length, tag);
    if (!walk.exact || integer(walk, "m_id") !== owner) throw ParameterWriter.unverified("A datum record could not be read exactly.");
    const label = readName(walk, cls);
    let chain: bigint | null = null;
    if (cls === "Grid") {
      const pointer = integer(walk, MEMBERSHIP_KEY);
      if (pointer === null || pointer < 0n) throw ParameterWriter.unverified("A grid's chain membership could not be read exactly.");
      if (pointer !== 0n) {
        const slot = walk.rootPointers?.get(MEMBERSHIP_KEY);
        const chainId = slot !== undefined ? integer(walk, CHAIN_ID, slot) : null;
        if (chainId === null || chainId <= 0n) throw ParameterWriter.unverified("A member grid does not identify its multi-segment grid.");
        chain = chainId;
      }
    }
    if (datums.has(owner)) throw ParameterWriter.unverified("A datum has duplicate project records.");
    datums.set(owner, { partition, cls, body, tag, walk, name: label, chain });
  }, pending);

  const target = datums.get(edit.elementId);
  if (!target) throw new RvtWriteRefused("unsupported-parameter-owner", "The element class does not have a verified writable datum name.");
  if (target.chain !== null) throw new RvtWriteRefused("read-only-parameter", "A multi-segment grid controls the names of its member grids.");

  const affected = new Set<bigint>([edit.elementId]);
  if (target.cls === "GridChain") {
    const listed = readChainMemberIds(target.walk);
    const members = new Set([...datums].filter(([, datum]) => datum.chain === edit.elementId).map(([id]) => id));
    if (listed === null || members.size !== new Set(listed).size || listed.some((id) => !members.has(id)) ||
      [...members].some((id) => datums.get(id)!.name.text !== target.name.text)) {
      throw ParameterWriter.unverified("The multi-segment grid and its members disagree.");
    }
    for (const id of listed) affected.add(id);
  }
  for (const [id, datum] of datums) {
    if (!affected.has(id) && (datum.cls === "Level") === (target.cls === "Level") && datum.name.text === name) {
      throw new RvtWriteRefused("invalid-parameter-value", "A datum in this name group already has the requested name.");
    }
  }

  const replacement = ParameterWriter.encodeText(name);
  const edits: ParameterWriter.RvtPartitionRecordEdit[] = [];
  for (const id of affected) {
    const datum = datums.get(id)!;
    const category = datum.cls === "Level" ? BuiltInCategory.OST_Levels : datum.cls === "Grid" ? BuiltInCategory.OST_Grids
      : BuiltInCategory.OST_GridChains;
    const header = headers.get(id);
    if (!header || header.partition !== datum.partition || header.category !== BigInt(category) || header.option !== -1n ||
      datum.walk.queue.some((tag) => walker.isA(tag, "GroupMembership"))) {
      throw ParameterWriter.unverified("The datum is outside a verified main-model context.");
    }
    GlobalParameterWriter.verifyElementParameter(walker, datum.walk, idWidth, elementIds, globals, edit.parameterId);
    if (datum.name.text === name) continue;
    const length = 4 + 2 * datum.name.text!.length;
    const updated = ParameterWriter.replaceValue(datum.body, datum.name.valueOffset, length, replacement);
    if (readName(walker.run(updated, 0, updated.length, datum.tag), datum.cls).text !== name) {
      throw ParameterWriter.unverified("The revised datum name could not be read back.");
    }
    edits.push(ParameterWriter.recordEdit(datum.partition, 102, id, updated));
  }
  return edits.length === 0 ? null : ParameterWriter.planResult(edits, null);
}

function readName(walk: Walk, datumClass: string): Capture {
  const field = datumClass === "GridChain" ? CHAIN_NAME : PLANE_NAME;
  const names = walk.exact ? walk.captures.filter((capture) => capture.atRoot && capture.key === field) : [];
  const name = names.length === 1 ? names[0]! : null;
  if (!name || name.kind !== CaptureKind.Text || !name.text || name.valueOffset < 0) {
    throw ParameterWriter.unverified("A datum does not have an exact saved name.");
  }
  return name;
}

/** `GridAxisReader.ReadChainMemberIds`: the member grids of a multi-segment grid, in curve-tag order, or null. */
export function readChainMemberIds(walk: Walk): bigint[] | null {
  const counts = walk.exact ? walk.captures.filter((field) => field.atRoot && field.key === CHAIN_MAP + "#") : [];
  const count = counts.length === 1 && counts[0]!.kind === CaptureKind.Integer ? counts[0]!.integer : null;
  if (count === null || count < 2n) return null;
  const order = new Map<number, bigint>();
  for (const pair of walk.records) {
    if (pair.values.get(ROOT_FIELD_KEY) !== CHAIN_MAP) continue;
    const tag = pair.values.get("first");
    const member = pair.values.get("second");
    if (typeof tag !== "bigint" || tag < 0n || tag > 0x7fffffffn || typeof member !== "bigint" || member <= 0n || order.has(Number(tag))) {
      return null;
    }
    order.set(Number(tag), member);
  }
  const values = [...order.entries()].sort((a, b) => a[0] - b[0]).map(([, member]) => member);
  return BigInt(order.size) === count && new Set(values).size === values.length ? values : null;
}
