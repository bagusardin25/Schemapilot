import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");

function runCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return execFileAsync(process.execPath, ["--import", "tsx", path.join(ROOT, "scripts", "ci-audit.mts"), ...args], {
    cwd: ROOT,
    timeout: 60_000,
    env: { ...process.env, SP_LLM_MODE: "off" },
  })
    .then(({ stdout, stderr }) => ({ code: 0, stdout, stderr }))
    .catch((e: { code?: number; stdout?: string; stderr?: string }) => ({
      code: typeof e.code === "number" ? e.code : 1,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
    }));
}

test("ci-audit CLI verifies local SQL files and writes PR Markdown + safe SQL bundle", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sp-ci-test-"));
  try {
    const schemaPath = path.join(dir, "schema.sql");
    const migPath = path.join(dir, "migration.sql");
    const workPath = path.join(dir, "workload.sql");
    const outMd = path.join(dir, "review.md");
    const outSql = path.join(dir, "patch.sql");

    fs.writeFileSync(
      schemaPath,
      `CREATE TABLE orders (
        id BIGSERIAL PRIMARY KEY,
        customer_id BIGINT NOT NULL,
        status TEXT NOT NULL,
        total_cents INT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );`
    );
    fs.writeFileSync(migPath, `CREATE INDEX idx_orders_customer ON orders (customer_id);`);
    fs.writeFileSync(
      workPath,
      `-- [READ Q1] customer orders
       SELECT id, status FROM orders WHERE customer_id = 42 ORDER BY created_at DESC LIMIT 20;`
    );

    const res = await runCli([
      "--schema",
      schemaPath,
      "--migration",
      migPath,
      "--workload",
      workPath,
      "--rows",
      "2000",
      "--out-md",
      outMd,
      "--out-sql",
      outSql,
    ]);

    assert.equal(res.code, 0, `expected exit 0, got ${res.code}\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
    assert.match(res.stdout, /\[SchemaPilot\] VERIFIED/);

    const md = fs.readFileSync(outMd, "utf8");
    assert.match(md, /SchemaPilot Verified Audit/);
    assert.match(md, /Proof Metrics/);

    const sql = fs.readFileSync(outSql, "utf8");
    assert.match(sql, /CREATE INDEX CONCURRENTLY/);
    assert.match(sql, /Rollback · COMMENTED OUT, NOT EXECUTED/);
    assert.match(sql, /-- DROP INDEX CONCURRENTLY/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ci-audit CLI exits with code 2 on invalid SQL input", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sp-ci-bad-"));
  try {
    const schemaPath = path.join(dir, "schema.sql");
    const migPath = path.join(dir, "migration.sql");
    fs.writeFileSync(schemaPath, `CREATE TABLE items (id INT PRIMARY KEY);`);
    fs.writeFileSync(migPath, `ALTER TABLE items ADD COLUMN x INT AUTO_INCREMENT;`);

    const res = await runCli(["--schema", schemaPath, "--migration", migPath, "--rows", "1000"]);
    assert.equal(res.code, 2);
    assert.match(res.stderr, /Input error/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
