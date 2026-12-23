import "./helpers/deterministic-env";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { AuditReport } from "../src/lib/types";
import { auditTitle, executeAudit } from "../src/server/orchestrator/pipeline";
import { AuditRun } from "../src/server/orchestrator/run";

/** Whole audits where a "cheaper" or "safer" patch used to break what the migration was for. */

after(() => {
  setTimeout(() => process.exit(process.exitCode ?? 0), 50).unref();
});

async function audit(name: string, req: { schemaSql: string; migrationSql: string; workloadSql: string; writeBudgetPct?: number }): Promise<AuditReport> {
  const run = new AuditRun(`test-${name}`, auditTitle(req), undefined);
  await executeAudit(run, req, null);
  assert.equal(run.error, null);
  assert.ok(run.report);
  return run.report;
}

const reason = (r: AuditReport, id: string) => r.gates?.find((g) => g.gate === id)?.reason ?? "";

test("a UNIQUE index over the write budget is reported as over budget, not removed", async () => {
  const report = await audit("unique-budget", {
    schemaSql: `CREATE TABLE orders (id BIGSERIAL PRIMARY KEY, customer_id INT NOT NULL, ref UUID NOT NULL DEFAULT gen_random_uuid(), total INT NOT NULL);`,
    migrationSql: `CREATE UNIQUE INDEX orders_ref_key ON orders (ref);`,
    workloadSql: `
      -- [READ Q1] by id
      SELECT id, total FROM orders WHERE id = 7;
      -- [WRITE W1] new order
      INSERT INTO orders (customer_id, total) VALUES (7, 10);`,
    writeBudgetPct: 10,
  });
  assert.match(report.expandMigrationSql, /CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS orders_ref_key ON orders \(ref\)/);
  assert.deepEqual(report.droppedIndexes ?? [], []);
  // Whether one index fits in 10% is a measurement; "verified without it" is not an option.
  if (report.status !== "verified") assert.match(reason(report, "workload_benchmark"), /WRITE_REGRESSION/);
});

test("rows can be updated while a NOT NULL column with a random default is being filled", async () => {
  const report = await audit("uuid-default", {
    schemaSql: `CREATE TABLE orders (id BIGSERIAL PRIMARY KEY, customer_id INT NOT NULL, total INT NOT NULL);`,
    migrationSql: `
      ALTER TABLE orders ADD COLUMN public_ref UUID NOT NULL DEFAULT gen_random_uuid();
      CREATE UNIQUE INDEX orders_public_ref_key ON orders (public_ref);`,
    workloadSql: `
      -- [WRITE W1] new order
      INSERT INTO orders (customer_id, total) VALUES (7, 10);
      -- [WRITE W2] change an existing order
      UPDATE orders SET total = 5 WHERE id = 100;`,
    writeBudgetPct: 200,
  });
  assert.equal(reason(report, "semantic_equivalence").includes("WRITE_INCOMPATIBLE"), false, reason(report, "semantic_equivalence"));
  assert.equal(report.gates?.find((g) => g.gate === "lock_safety")?.passed, true, reason(report, "lock_safety"));
  assert.match(report.contractMigrationSql, /ADD CONSTRAINT sp_orders_public_ref_not_null CHECK \(public_ref IS NOT NULL\) NOT VALID;\s+ALTER TABLE orders VALIDATE CONSTRAINT/);
  assert.match(report.expandMigrationSql, /CREATE UNIQUE INDEX CONCURRENTLY/);
});
