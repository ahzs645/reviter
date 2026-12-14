/**
 * The RvtIO writing port against RvtIO's own output, on small test projects
 * and families built by RvtIO's test suite (walls with openings, joins and
 * rooms; levels with dependent walls and plan views; global parameters;
 * loaded and standalone family parameters).
 *
 * tests/fixtures/rvtio-synthetic-files.json.gz holds the source files and
 * tests/fixtures/rvtio-synthetic-reference.json, for each edit or batch, the
 * outcome RvtIO's `edit-parameters` gave, its refusal message and, for a
 * write, the SHA-256 of every changed partition record and other stream.
 * Reviter must reach the same outcome with the same message and produce the
 * same bytes. It runs without the Autodesk sample models.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import test from "node:test";
import { gunzipSync } from "node:zlib";

import { readCfbLayout, readCfbStream } from "../lib/reviter/rvt-write/cfb-patch.ts";
import { readPartition } from "../lib/reviter/rvt-write/partition-stream.ts";
import { readSingleEntryZip } from "../lib/reviter/rvt-write/project-info.ts";
import { RvtWriteRefused } from "../lib/reviter/rvt-write/source.ts";
import { tagsOf } from "../lib/reviter/rvt-write/rvtio/parameter-writer.ts";
import { RvtRoot } from "../lib/reviter/rvt-write/rvtio/root.ts";
import { parseParameterId, setFamilyParameters, setParameters } from "../lib/reviter/rvt-write/rvtio/rvt-writer.ts";
import { FormatsSchema, readTfSchema, SchemaRelease } from "../lib/reviter/rvt-write/rvtio/tf-schema.ts";

type Edit = { elementId?: string; typeName?: string; parameter: string; value: string | null };
type Changes = { streams: string[]; records: Record<string, string> };
type Item = { source: string; edits: Edit[]; rvtio: string; message: string; changes: Changes | null };

const fixtures = new URL("./fixtures/", import.meta.url);
const files = JSON.parse(gunzipSync(readFileSync(new URL("rvtio-synthetic-files.json.gz", fixtures))).toString("utf8")) as Record<string, string>;
const reference = JSON.parse(readFileSync(new URL("rvtio-synthetic-reference.json", fixtures), "utf8")) as { items: Item[] };
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const equal = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((value, index) => value === b[index]);

function changes(source: Uint8Array, result: Uint8Array): Changes {
  const formats = new FormatsSchema(readTfSchema(new RvtRoot(source))!);
  const tags = tagsOf(formats)!;
  const idWidth = SchemaRelease.idWidth(SchemaRelease.fromSchema(formats))! as 4 | 8;
  const before = readCfbLayout(source);
  const after = readCfbLayout(result);
  const paths = new Set([...before.entries, ...after.entries].filter((entry) => entry.kind === "stream").map((entry) => entry.path));
  const streams: string[] = [];
  const records: Record<string, string> = {};
  for (const path of [...paths].sort()) {
    const has = (layout: typeof before) => layout.entries.some((entry) => entry.kind === "stream" && entry.path === path);
    if (!has(before) || !has(after)) {
      streams.push(path + (has(before) ? " (removed)" : " (added)"));
      continue;
    }
    const a = readCfbStream(source, path, before);
    const b = readCfbStream(result, path, after);
    if (equal(a, b)) continue;
    streams.push(path);
    if (/^Partitions\/\d+$/.test(path)) {
      const key = (record: { block: number; channel: number; owner: bigint }) => `${record.block}/${record.channel}/${record.owner}`;
      const old = new Map(readPartition(a, tags, idWidth).map((record) => [key(record), record.body]));
      const now = new Map(readPartition(b, tags, idWidth).map((record) => [key(record), record.body]));
      for (const name of new Set([...old.keys(), ...now.keys()])) {
        const x = old.get(name);
        const y = now.get(name);
        if (!x || !y || !equal(x, y)) records[`${path}#${name}`] = y ? sha(y) : "(removed)";
      }
    } else if (path === "ProjectInformation") {
      records[path] = `xml:${sha(readSingleEntryZip(b).data)}`;
    } else {
      records[path] = sha(b);
    }
  }
  return { streams, records };
}

test("the synthetic reference covers writes and refusals of the walls, levels, globals and family writers", () => {
  const written = (predicate: (item: Item) => boolean) => reference.items.some((item) => item.rvtio === "written" && predicate(item));
  assert.ok(written((item) => item.edits.some((edit) => edit.parameter === "LEVEL_ELEV")));
  assert.ok(written((item) => item.edits.some((edit) => edit.parameter === "WALL_USER_HEIGHT_PARAM")));
  assert.ok(written((item) => extname(item.source) === ".rfa"));
  assert.ok(reference.items.some((item) => item.rvtio.startsWith("refused:")));
});

test("every synthetic edit matches RvtIO's outcome, message and bytes", () => {
  const work = mkdtempSync(join(tmpdir(), "rvtio-synthetic-"));
  try {
    const mismatches: string[] = [];
    for (const [index, item] of reference.items.entries()) {
      const source = new Uint8Array(Buffer.from(files[item.source]!, "base64"));
      const sourcePath = join(work, basename(item.source));
      writeFileSync(sourcePath, source);
      const options = { sourcePath, outputPath: join(work, `out-${index}${extname(item.source)}`) };
      let outcome: string;
      let message = "";
      let result: Uint8Array | undefined;
      try {
        const edits = item.edits.map((edit) => ({ ...edit, parameterId: parseParameterId(edit.parameter) }));
        const written = extname(item.source) === ".rfa"
          ? setFamilyParameters(source, edits.map((edit) => ({ familyTypeName: edit.typeName!, parameterId: edit.parameterId, value: edit.value })), options)
          : setParameters(source, edits.map((edit) => ({ elementId: BigInt(edit.elementId!), parameterId: edit.parameterId, value: edit.value })), options);
        outcome = written.changedStreams.length ? "written" : "unchanged";
        result = written.bytes;
      } catch (error) {
        if (!(error instanceof RvtWriteRefused)) throw error;
        outcome = `refused:${error.code}`;
        message = error.message.trim();
      }
      rmSync(sourcePath, { force: true });
      const label = `${index} ${item.source} ${JSON.stringify(item.edits)}`;
      if (outcome !== item.rvtio) mismatches.push(`${label}: ${outcome}, RvtIO ${item.rvtio}`);
      else if (outcome.startsWith("refused:") && message !== item.message) mismatches.push(`${label}: message "${message}", RvtIO "${item.message}"`);
      else if (outcome === "written" && JSON.stringify(changes(source, result!)) !== JSON.stringify(item.changes)) mismatches.push(`${label}: bytes differ`);
    }
    assert.deepEqual(mismatches, []);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
