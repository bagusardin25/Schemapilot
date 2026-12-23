import "./helpers/deterministic-env";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { getPresetById } from "../src/lib/presets";
import type { AuditReport } from "../src/lib/types";
import { auditTitle, executeAudit } from "../src/server/orchestrator/pipeline";
import { AuditRun } from "../src/server/orchestrator/run";

/** Whole audits of column type changes: Gate 1 has to roll back rows written after the swap. */

after(() => {
  setTimeout(() => process.exit(process.exitCode ?? 0), 50).unref();
});

async function audit(name: string, req: { schemaSql: string; migrationSql: string; workloadSql: string }) {
  const run = new AuditRun(`test-${name}`, auditTitle(req), undefined);
  await executeAudit(run, req, null);
  assert.equal(run.error, null);
  assert.ok(run.report);
  const report: AuditReport = run.report;
  const gate = (id: string) => report.gates?.find((g) => g.gate === id);
  return { report, gate, trace: JSON.stringify(report.traceLogs ?? []) };
}

test("the ledger preset: the rollback restores rows written after the column swap", async () => {
  const preset = getPresetById("fintech-ledger-migration");
  const { report, gate, trace } = await audit("ledger", { schemaSql: preset.schemaSql, migrationSql: preset.migrationSql, workloadSql: preset.workloadSql });
  assert.equal(gate("lock_safety")?.passed, true, gate("lock_safety")?.reason);
  assert.equal(gate("semantic_equivalence")?.passed, true, gate("semantic_equivalence")?.reason);
  assert.match(trace, /including 25 rows written after the column swap/);
  assert.match(report.rollbackSql, /NEW\.amount_old := \(NEW\.amount::numeric \* 100\.0\)::integer;/);
  // The recovery comes before anything is dropped.
  assert.ok(report.rollbackSql.indexOf("sp_rb_ledger_entries_amount_fn") < report.rollbackSql.indexOf("DROP "), report.rollbackSql);
});

test("narrowing a varchar is audited with its length precheck in front", async () => {
  const { report, gate, trace } = await audit("narrow", {
    schemaSql: `CREATE TABLE tickets (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), org_id INT NOT NULL, subject VARCHAR(120) NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now());`,
    migrationSql: `ALTER TABLE tickets ALTER COLUMN subject TYPE VARCHAR(60);`,
    workloadSql: `
      -- [READ Q1] recent tickets
      SELECT id, subject FROM tickets WHERE org_id = 7 ORDER BY created_at DESC LIMIT 20;
      -- [WRITE W1] new ticket
      INSERT INTO tickets (org_id, subject) VALUES (7, 'Printer on fire');`,
  });
  assert.equal(gate("lock_safety")?.passed, true, gate("lock_safety")?.reason);
  assert.equal(gate("semantic_equivalence")?.passed, true, gate("semantic_equivalence")?.reason);
  assert.ok(report.expandMigrationSql.startsWith("-- Precheck"), report.expandMigrationSql);
  assert.doesNotMatch(report.contractMigrationSql, /::character varying/);
  assert.match(trace, /including 25 rows written after the column swap/);
});

test("a type change that needs a second column is reported as unsafe, never as verified", async () => {
  const { report, gate } = await audit("two-columns", {
    schemaSql: `CREATE TABLE lines (id BIGSERIAL PRIMARY KEY, qty INTEGER NOT NULL, rate NUMERIC NOT NULL DEFAULT 2);`,
    migrationSql: `ALTER TABLE lines ALTER COLUMN qty TYPE NUMERIC USING (qty * rate);`,
    workloadSql: `
      -- [WRITE W1] new line
      INSERT INTO lines (qty) VALUES (3);`,
  });
  assert.equal(report.status, "partial");
  assert.equal(gate("lock_safety")?.passed, false);
  assert.match(JSON.stringify(report), /its USING expression also reads rate/);
});
