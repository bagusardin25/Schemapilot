import "./helpers/deterministic-env";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { AuditReport } from "../src/lib/types";
import { auditTitle, executeAudit } from "../src/server/orchestrator/pipeline";
import { AuditRun } from "../src/server/orchestrator/run";

/**
 * End-to-end audits on the real PGlite sandbox with the deterministic engine (no LLM, no
 * network). Each case is a migration that used to end in a wrong verdict.
 */

interface Case {
  schemaSql: string;
  migrationSql: string;
  workloadSql: string;
}

async function audit(name: string, input: Case): Promise<{ report: AuditReport | null; error: string | null }> {
  const req = { ...input };
  const run = new AuditRun(`test-${name}`, auditTitle(req), undefined);
  await executeAudit(run, req, null);
  return { report: run.report ?? null, error: run.error };
}

const gatesOf = (r: AuditReport) => r.gates ?? [];
const gateReasons = (r: AuditReport) => gatesOf(r).map((g) => `${g.gate}: ${g.passed ? "pass" : g.reason}`).join("\n");
const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;

after(() => {
  // PGlite workers and the report store keep the process alive.
  setTimeout(() => process.exit(process.exitCode ?? 0), 50).unref();
});

test("FK + UNIQUE + RENAME + SET NOT NULL: one index per foreign key and a rollback that runs", async () => {
  const { report, error } = await audit("blog", {
    schemaSql: `
      CREATE TABLE users (id BIGSERIAL PRIMARY KEY, email TEXT NOT NULL, name TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
      CREATE TABLE posts (id BIGSERIAL PRIMARY KEY, author_id BIGINT NOT NULL, title TEXT, body TEXT, published BOOLEAN NOT NULL DEFAULT false, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
      CREATE TABLE comments (id BIGSERIAL PRIMARY KEY, post_id BIGINT NOT NULL REFERENCES posts(id), user_id BIGINT NOT NULL REFERENCES users(id), body TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now());`,
    migrationSql: `
      ALTER TABLE posts ADD CONSTRAINT posts_author_fk FOREIGN KEY (author_id) REFERENCES users(id);
      ALTER TABLE users ADD CONSTRAINT users_email_key UNIQUE (email);
      ALTER TABLE posts RENAME COLUMN body TO content;
      ALTER TABLE posts ALTER COLUMN title SET NOT NULL;
      ALTER TABLE users ADD COLUMN last_login_at TIMESTAMPTZ;
      CREATE INDEX posts_author_idx ON posts (author_id);`,
    workloadSql: `
      -- [READ Q1] author feed
      SELECT p.id, p.title, p.created_at FROM posts p WHERE p.author_id = 42 AND p.published = true ORDER BY p.created_at DESC LIMIT 20;
      -- [WRITE W1] new comment
      INSERT INTO comments (post_id, user_id, body) VALUES (1, 1, 'hello');`,
  });
  assert.equal(error, null);
  assert.ok(report);
  const gates = Object.fromEntries(gatesOf(report).map((g) => [g.gate, g.passed]));
  assert.equal(gates.lock_safety, true, gateReasons(report));
  assert.equal(gates.semantic_equivalence, true, gateReasons(report));

  // The migration's own index already leads with the foreign key's column: no second one.
  assert.equal(count(report.expandMigrationSql, "ON posts (author_id)"), 1, report.expandMigrationSql);
  assert.doesNotMatch(report.expandMigrationSql, /posts_author_id_idx/);

  // A unique index cannot be dropped while its constraint exists: the constraint goes first.
  const dropConstraint = report.rollbackSql.indexOf("DROP CONSTRAINT IF EXISTS users_email_key");
  const dropIndex = report.rollbackSql.indexOf("DROP INDEX CONCURRENTLY IF EXISTS users_email_key");
  assert.ok(dropConstraint >= 0 && dropIndex > dropConstraint, report.rollbackSql);
});

test("a foreign key with no index anywhere still gets one", async () => {
  const { report } = await audit("fk-only", {
    schemaSql: `
      CREATE TABLE teams (id BIGSERIAL PRIMARY KEY, name TEXT NOT NULL);
      CREATE TABLE members (id BIGSERIAL PRIMARY KEY, team_id BIGINT NOT NULL, email TEXT NOT NULL);`,
    migrationSql: `ALTER TABLE members ADD CONSTRAINT members_team_fk FOREIGN KEY (team_id) REFERENCES teams(id);`,
    workloadSql: `
      -- [READ Q1] team
      SELECT id, name FROM teams WHERE id = 3;
      -- [WRITE W1] join
      INSERT INTO members (team_id, email) VALUES (1, 'a@example.com');`,
  });
  assert.ok(report);
  assert.match(report.expandMigrationSql, /CREATE INDEX CONCURRENTLY IF NOT EXISTS members_team_id_idx ON members \(team_id\)/);
  assert.match(report.rollbackSql, /DROP INDEX CONCURRENTLY IF EXISTS members_team_id_idx/);
  assert.equal(gatesOf(report).find((g) => g.gate === "lock_safety")?.passed, true, gateReasons(report));
});

test("ALTER TYPE ... ADD VALUE is a declared irreversible change, not a failed rollback", async () => {
  const { report, error } = await audit("enum", {
    schemaSql: `
      CREATE TYPE ticket_status AS ENUM ('open', 'pending', 'closed');
      CREATE TABLE tickets (id BIGSERIAL PRIMARY KEY, org_id INT NOT NULL, status ticket_status NOT NULL DEFAULT 'open', subject TEXT NOT NULL, legacy_code TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now());`,
    migrationSql: `
      ALTER TYPE ticket_status ADD VALUE 'escalated';
      ALTER TABLE tickets DROP COLUMN legacy_code;
      ALTER TABLE tickets ADD COLUMN priority INT NOT NULL DEFAULT 3;`,
    workloadSql: `
      -- [READ Q1] open tickets per org
      SELECT id, subject FROM tickets WHERE org_id = 7 AND status = 'open' ORDER BY created_at DESC LIMIT 50;
      -- [WRITE W1] new ticket
      INSERT INTO tickets (org_id, subject) VALUES (7, 'Printer on fire');`,
  });
  assert.equal(error, null);
  assert.ok(report);
  assert.equal(gatesOf(report).find((g) => g.gate === "lock_safety")?.passed, true, gateReasons(report));
  assert.match(report.rollbackSql, /Irreversible: 'escalated' stays in enum ticket_status/);
  assert.match(report.expandMigrationSql, /ALTER TYPE ticket_status ADD VALUE 'escalated'/);
});

test("a workload query that cannot run before or after the migration is an input error", async () => {
  const { report, error } = await audit("typo", {
    schemaSql: `CREATE TABLE items (id BIGSERIAL PRIMARY KEY, sku TEXT NOT NULL, price INT NOT NULL);`,
    migrationSql: `ALTER TABLE items ADD COLUMN stock INT NOT NULL DEFAULT 0;`,
    workloadSql: `
      -- [READ Q1] by sku
      SELECT id FROM items WHERE sku = 'A-1';
      -- [READ Q2] typo table
      SELECT count(*) FROM itemz WHERE price > 10;`,
  });
  assert.equal(report, null);
  assert.match(error ?? "", /Workload queries: Workload query Q2 cannot run on this schema, before or after the migration: relation "itemz" does not exist/);
});

test("a workload query that only works after the migration is accepted", async () => {
  const { report, error } = await audit("new-column", {
    schemaSql: `CREATE TABLE items (id BIGSERIAL PRIMARY KEY, sku TEXT NOT NULL, price INT NOT NULL);`,
    migrationSql: `ALTER TABLE items ADD COLUMN stock INT NOT NULL DEFAULT 0;`,
    workloadSql: `
      -- [READ Q1] in stock
      SELECT id FROM items WHERE stock > 0 AND price > 10;`,
  });
  assert.equal(error, null);
  assert.ok(report);
  assert.equal(gatesOf(report).find((g) => g.gate === "semantic_equivalence")?.passed, true, gateReasons(report));
  assert.doesNotMatch(gatesOf(report).find((g) => g.gate === "workload_benchmark")?.reason ?? "", /already under/i);
  assert.doesNotMatch(report.executiveSummary ?? "", /already ran in 0 ms/i);
});

test("a migration with no workload still gets a lock-safety audit with a tested rollback", async () => {
  const { report, error } = await audit("lock-only", {
    schemaSql: `
      CREATE TABLE accounts (id BIGSERIAL PRIMARY KEY, email TEXT NOT NULL, plan TEXT NOT NULL DEFAULT 'free');
      CREATE TABLE invoices (id BIGSERIAL PRIMARY KEY, account_id BIGINT NOT NULL, total_cents INT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now());`,
    migrationSql: `
      ALTER TABLE invoices ADD CONSTRAINT invoices_account_fk FOREIGN KEY (account_id) REFERENCES accounts(id);
      CREATE INDEX invoices_created_idx ON invoices (created_at);
      ALTER TABLE accounts ADD CONSTRAINT accounts_email_key UNIQUE (email);`,
    workloadSql: "",
  });
  assert.equal(error, null);
  assert.ok(report);
  assert.equal(report.status, "verified", gateReasons(report));
  assert.equal(report.targetQueryId ?? null, null);
  assert.match(gatesOf(report).find((g) => g.gate === "workload_benchmark")?.reason ?? "", /No workload supplied/);
  assert.match(report.executiveSummary ?? "", /No workload was supplied, so nothing was benchmarked/);
  assert.match(report.expandMigrationSql, /CREATE INDEX CONCURRENTLY IF NOT EXISTS invoices_created_idx/);
  assert.match(report.expandMigrationSql, /FOREIGN KEY \(account_id\) REFERENCES accounts\(id\) NOT VALID/);
  // The migration's index is on created_at, so the foreign key still needs its own.
  assert.match(report.expandMigrationSql, /invoices_account_id_idx ON invoices \(account_id\)/);
});

test("a per-audit write budget is the one Gate 3 enforces and the report quotes", async () => {
  const req = {
    schemaSql: `CREATE TABLE events (id BIGSERIAL PRIMARY KEY, tenant_id INT NOT NULL, kind TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now());`,
    migrationSql: `ALTER TABLE events ADD COLUMN source TEXT;`,
    workloadSql: `
      -- [READ Q1] tenant feed
      SELECT id, kind, created_at FROM events WHERE tenant_id = 7 ORDER BY created_at DESC LIMIT 20;
      -- [WRITE W1] ingest
      INSERT INTO events (tenant_id, kind) VALUES (7, 'click');`,
    writeBudgetPct: 10,
  };
  const run = new AuditRun("test-write-budget", auditTitle(req), undefined);
  await executeAudit(run, req, null);
  assert.equal(run.error, null);
  const report = run.report;
  assert.ok(report);
  assert.equal(report.writeBudgetPct, 10);
  const gate3 = gatesOf(report).find((g) => g.gate === "workload_benchmark");
  assert.equal(gate3?.metrics.writeBudgetPct, 10);
  // Every iteration was judged against the same budget, whatever its verdict.
  for (const h of report.iterationHistory ?? []) {
    assert.equal(h.gates.find((g) => g.gate === "workload_benchmark")?.metrics.writeBudgetPct, 10);
  }
  if (gate3 && !gate3.passed) assert.match(gate3.reason ?? "", /10% budget/);
});
