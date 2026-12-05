import assert from "node:assert/strict";
import { test } from "node:test";
import type { AuditReport, QueryEquivalence } from "../src/lib/types";
import { bufferHeadline, readHeadline, readPhrase, writeHeadline } from "../src/components/report/headline";
import { sqlBundle } from "../src/components/report/patch-sql";

const proof = (queryId: string, type: "READ" | "WRITE"): QueryEquivalence =>
  ({ queryId, label: queryId, type, beforeRows: 1, afterRows: 1, beforeHash: "a", afterHash: "a", matched: true, beforeMs: 1, afterMs: 1, beforeBuffers: 1, afterBuffers: 1, method: "" }) as QueryEquivalence;

function report(over: Partial<Omit<AuditReport, "summary">> & { summary?: Partial<AuditReport["summary"]> }): AuditReport {
  const { summary, ...rest } = over;
  return {
    id: "rpt-test",
    status: "verified",
    writeBudgetPct: 75,
    queryProofs: [],
    expandMigrationSql: "",
    contractMigrationSql: "",
    rollbackSql: "",
    gates: [],
    ...rest,
    summary: {
      beforeReadMs: 0,
      afterReadMs: 0,
      speedupMultiplier: 0,
      bufferReductionPct: 0,
      writeOverheadPct: 0,
      locksEliminated: 2,
      allGatesPassed: true,
      ...summary,
    },
  } as AuditReport;
}

test("an audit without a workload shows a dash and the reason, never 0×", () => {
  const r = report({});
  assert.deepEqual(readHeadline(r), { label: "Read speedup", value: "—", note: "No workload supplied", measured: false });
  assert.equal(bufferHeadline(r).value, "—");
  assert.equal(writeHeadline(r).note, "No workload supplied");
  assert.equal(readPhrase(r), null);
  const sql = sqlBundle(r);
  assert.match(sql, /No workload was benchmarked/);
  assert.doesNotMatch(sql, /0x/);
});

test("a workload with writes only reports the write cost and no read figure", () => {
  const r = report({ queryProofs: [proof("W1", "WRITE")], summary: { writeOverheadPct: 12.5 } });
  assert.equal(readHeadline(r).note, "No READ query in the workload");
  assert.deepEqual({ value: writeHeadline(r).value, ok: writeHeadline(r).ok }, { value: "+12.5%", ok: true });
  assert.match(sqlBundle(r), /Measured: write \+12\.5%/);
});

test("a measured speedup is shown with its latencies, and an over-budget write is flagged", () => {
  const r = report({
    queryProofs: [proof("Q1", "READ"), proof("W1", "WRITE")],
    summary: { beforeReadMs: 5.4, afterReadMs: 0.23, speedupMultiplier: 23.7, bufferReductionPct: 94.4, writeOverheadPct: 91 },
  });
  assert.deepEqual(readHeadline(r), { label: "Read speedup", value: "23.7×", note: "5.4 ms → 0.23 ms", measured: true });
  assert.equal(bufferHeadline(r).value, "−94.4%");
  assert.deepEqual({ note: writeHeadline(r).note, ok: writeHeadline(r).ok }, { note: "Over the 75% budget", ok: false });
  assert.equal(readPhrase(r), "23.7x read speedup");
});

test("a target that was already fast shows its latencies instead of a noise ratio", () => {
  const r = report({
    queryProofs: [proof("Q1", "READ")],
    summary: { beforeReadMs: 0.31, afterReadMs: 0.52, speedupMultiplier: 0.6, bufferReductionPct: -8 },
    gates: [{ gate: "workload_benchmark", passed: true, metrics: { alreadyFast: true, fastQueryMs: 1 } }],
  });
  const h = readHeadline(r);
  assert.equal(h.label, "Target read");
  assert.equal(h.value, "0.52 ms");
  assert.match(h.note, /Already under 1 ms/);
  assert.equal(bufferHeadline(r).value, "+8%");
  assert.equal(readPhrase(r), "target read 0.31 → 0.52 ms");
});
