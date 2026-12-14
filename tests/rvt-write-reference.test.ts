/**
 * Reviter's RVT writers against RvtIO's own output.
 *
 * tests/fixtures/rvtio-write-reference.json holds, for each edit, the outcome
 * RvtIO's `set-parameter` gave on the Autodesk sample models and, for a write,
 * the SHA-256 of every partition record it changed. Reviter must reach the
 * same outcome (the same refusal code) and change exactly the same records to
 * exactly the same bytes. Set RVT_BENCHMARK_INPUTS to the folder holding the
 * sample models (as for the benchmark regression test) to run it.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { BENCHMARK_MODELS, type BenchmarkModel } from "../scripts/lib/rvt-benchmark.ts";
import { readCfbLayout, readCfbStream } from "../lib/reviter/rvt-write/cfb-patch.ts";
import { setDatumName } from "../lib/reviter/rvt-write/datum-name.ts";
import { ELEMENT_TEXT_PARAMETERS, setElementText, type ElementTextParameter } from "../lib/reviter/rvt-write/element-text.ts";
import { readPartition } from "../lib/reviter/rvt-write/partition-stream.ts";
import { openRvtForWrite, RvtWriteRefused } from "../lib/reviter/rvt-write/source.ts";
import { setUserParameter } from "../lib/reviter/rvt-write/user-parameter.ts";
import { parseParameterId, setParameters } from "../lib/reviter/rvt-write/rvtio/rvt-writer.ts";

type Reference = {
  model: BenchmarkModel;
  elementId: string;
  parameter: string;
  value: string;
  rvtio: string;
  streams: string[];
  records: Record<string, string>;
};

const reference = JSON.parse(readFileSync(new URL("./fixtures/rvtio-write-reference.json", import.meta.url), "utf8")) as {
  edits: Reference[];
};
const inputs = process.env.RVT_BENCHMARK_INPUTS;
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

function write(file: Uint8Array, edit: Reference) {
  const id = BigInt(edit.elementId);
  if (edit.parameter === "DATUM_TEXT") return setDatumName(file, id, edit.value);
  if (edit.parameter in ELEMENT_TEXT_PARAMETERS) return setElementText(file, id, edit.parameter as ElementTextParameter, edit.value);
  return setUserParameter(file, id, BigInt(edit.parameter), edit.value);
}

/** The same edit through the port of RvtIO's writer. */
function writeWithPort(file: Uint8Array, edit: Reference) {
  return setParameters(file, [{ elementId: BigInt(edit.elementId), parameterId: parseParameterId(edit.parameter), value: edit.value }]);
}

function changes(source: Uint8Array, result: Uint8Array) {
  const base = openRvtForWrite(source);
  const before = readCfbLayout(source);
  const after = readCfbLayout(result);
  const streams: string[] = [];
  const records: Record<string, string> = {};
  for (const entry of before.entries) {
    if (entry.kind !== "stream") continue;
    const a = readCfbStream(source, entry.path, before);
    const b = readCfbStream(result, entry.path, after);
    if (sha(a) === sha(b)) continue;
    streams.push(entry.path);
    if (!/^Partitions\/\d+$/.test(entry.path)) continue;
    const old = new Map(readPartition(a, base.tags, base.idWidth).map((r) => [`${r.block}/${r.channel}/${r.owner}`, sha(r.body)]));
    for (const r of readPartition(b, base.tags, base.idWidth)) {
      const key = `${r.block}/${r.channel}/${r.owner}`;
      if (old.get(key) !== sha(r.body)) records[`${entry.path}#${key}`] = sha(r.body);
    }
  }
  return { streams, records };
}

test("the reference covers writes and refusals of every ported writer", () => {
  const outcomes = new Set(reference.edits.map((edit) => edit.rvtio.split(":")[0]));
  assert.ok(outcomes.has("written") && outcomes.has("refused"));
  for (const parameter of ["ALL_MODEL_MARK", "ALL_MODEL_INSTANCE_COMMENTS", "ALL_MODEL_TYPE_MARK", "DATUM_TEXT", "26010"]) {
    assert.ok(reference.edits.some((edit) => edit.parameter === parameter && edit.rvtio === "written"), parameter);
  }
});

for (const [name, writer] of [["Reviter's writers", write], ["the RvtIO port", writeWithPort]] as const) {
  for (const model of [...new Set(reference.edits.map((edit) => edit.model))]) {
    const path = inputs ? join(inputs, BENCHMARK_MODELS[model].rvt) : "";
    test(`${name}: writes to ${model} match RvtIO record for record`, { skip: !existsSync(path) && "set RVT_BENCHMARK_INPUTS to run" }, () => {
      const file = new Uint8Array(readFileSync(path));
      for (const edit of reference.edits.filter((entry) => entry.model === model)) {
        const label = `${edit.elementId} ${edit.parameter}=${JSON.stringify(edit.value)}`;
        let outcome: string;
        let bytes: Uint8Array | undefined;
        try {
          const result = writer(file, edit);
          outcome = result.changedStreams.length ? "written" : "unchanged";
          bytes = result.bytes;
        } catch (error) {
          if (!(error instanceof RvtWriteRefused)) throw error;
          outcome = `refused:${error.code}`;
        }
        assert.equal(outcome, edit.rvtio, label);
        if (outcome === "written") assert.deepEqual(changes(file, bytes!), { streams: edit.streams, records: edit.records }, label);
      }
    });
  }
}
