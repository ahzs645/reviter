import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import type { SchemaStream, SchemaStreamClass, SchemaStreamProperty } from "../lib/reviter/schema-reader.ts";
import { readCfbLayout, readCfbStream } from "../lib/reviter/rvt-write/cfb-patch.ts";
import { readElementText, setElementText } from "../lib/reviter/rvt-write/element-text.ts";
import { RecordWalker } from "../lib/reviter/rvt-write/record-walker.ts";
import { openRvtForWrite, recordClass, RvtWriteRefused, scanProjectRecords } from "../lib/reviter/rvt-write/source.ts";

// A five-class schema: Identifier(m_id i64), ElementId(Identifier inline), Element(m_id ElementId, m_store owned
// pointer), Wall : Element (m_name text, m_cache not stored), Store(m_rows counted Row), Row(m_paramId, m_value).
function property(name: string, fieldType: number, extra: Partial<SchemaStreamProperty> = {}): SchemaStreamProperty {
  return { name, fieldType, loadingMode: 0, itemMode: 0, unknownWord: 0, ...extra } as SchemaStreamProperty;
}

function syntheticSchema(): SchemaStream {
  const classes: SchemaStreamClass[] = [];
  const add = (name: string, parent: string | undefined, properties: SchemaStreamProperty[]) => {
    const index = 12 + classes.length;
    const parentClass = parent ? classes.find((entry) => entry.name === parent)! : undefined;
    classes.push({
      index,
      name,
      parent: parentClass ? { kind: "reference", index: parentClass.index, name: parent! } : { kind: "none" },
      version: 1,
      propertyCount: properties.length,
      properties,
      guids: [],
      unknownWord: 0,
      inline: false,
      offset: 0,
      endOffset: 0,
    });
    return index;
  };
  const ref = (name: string) => ({ kind: "reference" as const, index: classes.find((c) => c.name === name)!.index, name });
  add("Identifier", undefined, [property("m_id64", 11)]);
  add("ElementId", "Identifier", []);
  add("Row", undefined, [property("m_paramId", 14, { staticType: ref("ElementId") }), property("m_value", 8)]);
  add("Store", undefined, [property("m_rows", 14, { itemMode: 5, staticType: ref("Row") })]);
  add("Element", undefined, [property("m_id", 14, { staticType: ref("ElementId") }), property("m_store", 14, { loadingMode: 1 })]);
  add("Wall", "Element", [property("m_name", 8), property("m_cache", 4, { unknownWord: 2 })]);
  return { classes, classesByIndex: new Map(classes.map((entry) => [entry.index, entry])) } as SchemaStream;
}

class Bytes {
  parts: number[] = [];
  u16(v: number) { this.parts.push(v & 0xff, v >> 8); return this; }
  u32(v: number) { for (let i = 0; i < 4; i += 1) this.parts.push((v >>> (8 * i)) & 0xff); return this; }
  i64(v: bigint) { const b = new Uint8Array(8); new DataView(b.buffer).setBigInt64(0, v, true); this.parts.push(...b); return this; }
  text(s: string) { this.u32(s.length); for (const ch of s) this.u16(ch.charCodeAt(0)); return this; }
  done() { return new Uint8Array(this.parts); }
}

const schema = syntheticSchema();
const walker = new RecordWalker(schema);
const tag = (name: string) => schema.classes.find((entry) => entry.name === name)!.index;

function wallBody(rows: Array<[bigint, string]> | null): Uint8Array {
  const b = new Bytes().u16(tag("Wall")).i64(423099n);
  if (rows === null) b.u32(0);
  else b.u32(1).u16(tag("Store"));
  b.text("Basic Wall");
  if (rows) {
    b.u32(rows.length);
    for (const [id, value] of rows) b.i64(id).text(value);
  }
  return b.done();
}

test("the walk reads base fields first, skips unstored fields and reads queued objects after the root", () => {
  assert.equal(walker.idWidth, 8);
  assert.ok(walker.isA(tag("Wall"), "Element"));
  assert.deepEqual(walker.storedFields(tag("Wall")).map((f) => f.property.name), ["m_id", "m_store", "m_name"]);

  const walk = walker.walk(wallBody([[-1010106n, "Checked"], [-1001203n, "W-101"]]));
  assert.equal(walk.error, undefined);
  assert.ok(walk.rootRead && walk.exact);
  assert.deepEqual(walk.queue, [tag("Store")]);
  const id = walk.captures.find((c) => c.field === "m_id")!;
  assert.equal(id.integer, 423099n);
  assert.ok(id.isElementId && id.atRoot);
  const pointer = walk.captures.find((c) => c.field === "m_store")!;
  assert.equal(pointer.kind, "pointer");
  assert.equal(pointer.targetQueueIndex, 0);
  const count = walk.captures.find((c) => c.count)!;
  assert.equal(count.integer, 2n);
  assert.equal(count.queueIndex, 0);
  assert.equal(count.offset, walk.queueStart[0]);
  assert.deepEqual(
    walk.captures.filter((c) => c.declaringClass === "Row").map((c) => c.integer ?? c.text),
    [-1010106n, "Checked", -1001203n, "W-101"],
  );

  const empty = walker.walk(wallBody(null));
  assert.ok(empty.exact);
  assert.deepEqual(empty.queue, []);
});

test("a walk that does not end exactly at the body's end is reported, not guessed", () => {
  const body = wallBody([[-1001203n, "W-101"]]);
  const truncated = walker.walk(body.subarray(0, body.length - 1));
  assert.equal(truncated.exact, false);
  assert.match(truncated.error ?? "", /end of payload/);

  const extra = walker.walk(new Uint8Array([...body, 0]));
  assert.equal(extra.exact, false);
  assert.equal(extra.error, undefined);

  const unknown = walker.walk(new Uint8Array([0xff, 0x7f, ...body.subarray(2)]));
  assert.equal(unknown.rootRead, false);
  assert.match(unknown.error ?? "", /class tag/);

  // A count larger than the bytes left is refused before any item is read.
  const huge = new Bytes().u16(tag("Wall")).i64(1n).u32(1).u16(tag("Store")).text("x").u32(0x10000).done();
  assert.match(walker.walk(huge).error ?? "", /count 65536/);
});

const sourceRvt = process.env.RVT_WRITE_SOURCE_RVT;

test("every project record of a Revit-saved file is read through its root fields", { skip: !sourceRvt }, () => {
  const source = openRvtForWrite(new Uint8Array(readFileSync(sourceRvt!)));
  let records = 0;
  let exact = 0;
  const failures: string[] = [];
  scanProjectRecords(source, (partition, record) => {
    // An empty body (owner -1) carries no class tag to walk.
    if (record.channel !== 102 || record.body.length < 2) return;
    records += 1;
    const walk = source.walker.walk(record.body);
    if (walk.exact) exact += 1;
    // Entity records are read through their root and stop where the entity schemas would be needed.
    else if (!walk.rootRead && failures.length < 5) failures.push(`${partition} ${record.owner}: ${walk.error}`);
  });
  assert.deepEqual(failures, []);
  assert.ok(records > 0 && exact / records > 0.95, `${exact}/${records} exact`);
});

test("Mark and Comments are written on a wall of a Revit-saved file and read back", { skip: !sourceRvt }, () => {
  const file = new Uint8Array(readFileSync(sourceRvt!));
  const source = openRvtForWrite(file);
  const walls: bigint[] = [];
  let familyInstance: bigint | undefined;
  const swall = source.classIndex("SWall");
  const instance = source.classIndex("FamilyInstance");
  scanProjectRecords(source, (_partition, record) => {
    if (record.channel !== 102) return;
    const classId = recordClass(record.body);
    if (classId === swall && walls.length < 10) walls.push(record.owner);
    if (classId === instance && familyInstance === undefined) familyInstance = record.owner;
  });

  let wall: bigint | undefined;
  let mark: ReturnType<typeof setElementText> | undefined;
  for (const candidate of walls) {
    try {
      if (readElementText(file, candidate, "ALL_MODEL_MARK") !== null) continue;
      mark = setElementText(file, candidate, "ALL_MODEL_MARK", "W-101 – checked");
      wall = candidate;
      break;
    } catch (error) {
      if (!(error instanceof RvtWriteRefused)) throw error;
    }
  }
  assert.ok(wall !== undefined && mark, "no wall in the first ten could be written");
  assert.equal(mark.previous, null);
  assert.deepEqual(mark.changedStreams, [mark.partition]);
  assert.equal(readElementText(mark.bytes, wall, "ALL_MODEL_MARK"), "W-101 – checked");

  const before = readCfbLayout(file);
  const after = readCfbLayout(mark.bytes);
  for (const entry of before.entries) {
    if (entry.kind !== "stream" || entry.path === mark.partition) continue;
    assert.deepEqual(readCfbStream(mark.bytes, entry.path, after), readCfbStream(file, entry.path, before), entry.path);
  }

  const comments = setElementText(mark.bytes, wall, "ALL_MODEL_INSTANCE_COMMENTS", "Checked by Reviter");
  const replaced = setElementText(comments.bytes, wall, "ALL_MODEL_MARK", "W-101 revised");
  assert.equal(replaced.previous, "W-101 – checked");
  assert.equal(readElementText(replaced.bytes, wall, "ALL_MODEL_MARK"), "W-101 revised");
  assert.equal(readElementText(replaced.bytes, wall, "ALL_MODEL_INSTANCE_COMMENTS"), "Checked by Reviter");

  assert.throws(() => setElementText(file, wall, "ALL_MODEL_MARK", "bad\u0001"), RvtWriteRefused);
  assert.throws(() => setElementText(file, 999_999_999n, "ALL_MODEL_MARK", "x"), (e) => e instanceof RvtWriteRefused && e.code === "missing-element");
  if (familyInstance !== undefined) {
    // A family instance is written when RvtIO's family checks hold and refused otherwise (see
    // tests/rvt-write-reference.test.ts for both against RvtIO's output); it never fails another way.
    try {
      const instanceMark = setElementText(file, familyInstance, "ALL_MODEL_MARK", "F-1");
      assert.equal(readElementText(instanceMark.bytes, familyInstance, "ALL_MODEL_MARK"), "F-1");
    } catch (error) {
      assert.ok(error instanceof RvtWriteRefused && error.code === "unverified-parameter-storage", String(error));
    }
  }
  // Type identity fields belong to types, not walls.
  assert.throws(
    () => setElementText(file, wall, "ALL_MODEL_TYPE_MARK", "x"),
    (e) => e instanceof RvtWriteRefused && e.code === "unsupported-parameter-owner",
  );
});
