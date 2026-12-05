import type { Sandbox } from "../sandbox/client";
import { SandboxQueryError } from "../sandbox/client";
import { splitStatements, tokenize, type SqlStatement } from "../sql/parser";
import { introspect, relfilenodes, type CatalogSnapshot } from "./introspect";

export interface StatementRun {
  index: number;
  sql: string;
  kind: string;
  ms: number;
  ok: boolean;
  error?: string;
  errorCode?: string;
  /** Pre-existing tables whose relfilenode changed during this statement (= table rewrite). */
  rewritten: string[];
  skipped?: string;
}

export interface RunResult {
  runs: StatementRun[];
  failed: StatementRun | null;
  totalMs: number;
}

function errInfo(e: unknown) {
  if (e instanceof SandboxQueryError) return { error: e.message, errorCode: e.code };
  return { error: (e as Error)?.message ?? String(e), errorCode: undefined };
}

/**
 * Executes statements one by one (never batched, so CREATE INDEX CONCURRENTLY and VACUUM run
 * outside implicit transaction blocks), timing each and detecting table rewrites.
 */
export async function runStatements(
  sb: Sandbox,
  stmts: Pick<SqlStatement, "text" | "kind">[],
  opts: { trackRewrites?: boolean; timeoutMs?: number; onStatement?: (run: StatementRun) => void } = {}
): Promise<RunResult> {
  const runs: StatementRun[] = [];
  const t0 = performance.now();
  let before = opts.trackRewrites ? await relfilenodes(sb) : null;
  for (let i = 0; i < stmts.length; i++) {
    const s = stmts[i];
    const start = performance.now();
    try {
      await sb.exec(s.text, { timeoutMs: opts.timeoutMs });
      const ms = performance.now() - start;
      let rewritten: string[] = [];
      if (before) {
        const after = await relfilenodes(sb);
        rewritten = [...after.entries()].filter(([name, node]) => before!.has(name) && before!.get(name) !== node).map(([name]) => name);
        before = after;
      }
      const run: StatementRun = { index: i, sql: s.text, kind: s.kind, ms, ok: true, rewritten };
      runs.push(run);
      opts.onStatement?.(run);
    } catch (e) {
      const run: StatementRun = { index: i, sql: s.text, kind: s.kind, ms: performance.now() - start, ok: false, rewritten: [], ...errInfo(e) };
      runs.push(run);
      opts.onStatement?.(run);
      if (sb.alive) await sb.exec("ROLLBACK").catch(() => undefined);
      return { runs, failed: run, totalMs: performance.now() - t0 };
    }
  }
  return { runs, failed: null, totalMs: performance.now() - t0 };
}

/** Removes the CONCURRENTLY keyword so a statement can run inside a transaction block. */
export async function stripConcurrently(text: string): Promise<string> {
  const toks = await tokenize(text);
  const hit = toks.find((t) => t.keyword === "CONCURRENTLY");
  if (!hit) return text;
  return (text.slice(0, hit.start) + text.slice(hit.end)).replace(/\s{2,}/g, " ");
}

export interface EmptyProbeResult {
  ok: boolean;
  catalog: CatalogSnapshot | null;
  failed?: StatementRun;
  skipped: string[];
}

/**
 * Applies the migration to the empty schema inside a transaction, introspects the result and
 * rolls back. Reveals what the migration intends (new columns, constraints, indexes) before
 * any data exists, so the seeder can respect constraints the migration will add. `onMigrated`
 * runs inside that transaction, on the migrated schema.
 */
export async function emptyProbe(sb: Sandbox, migration: SqlStatement[], onMigrated?: () => Promise<void>): Promise<EmptyProbeResult> {
  const prepared: { text: string; kind: string }[] = [];
  const skipped: string[] = [];
  for (const s of migration) {
    if (s.kind === "TransactionStmt" || s.kind === "VacuumStmt") {
      skipped.push(s.text.split("\n")[0]);
      continue;
    }
    if (s.kind === "DoStmt" && /\b(COMMIT|ROLLBACK)\b/i.test(s.text)) {
      skipped.push("DO block with transaction control");
      continue;
    }
    const text = ["IndexStmt", "DropStmt", "ReindexStmt"].includes(s.kind) ? await stripConcurrently(s.text) : s.text;
    prepared.push({ text, kind: s.kind });
  }
  await sb.exec("BEGIN");
  try {
    const res = await runStatements(sb, prepared);
    if (res.failed) {
      return { ok: false, catalog: null, failed: res.failed, skipped };
    }
    const catalog = await introspect(sb);
    // Runs while the migrated schema is still visible, before the rollback.
    if (onMigrated) await onMigrated();
    return { ok: true, catalog, skipped };
  } finally {
    if (sb.alive) await sb.exec("ROLLBACK").catch(() => undefined);
  }
}

/** Applies schema DDL statement by statement with precise error attribution. */
export async function applySchema(sb: Sandbox, schemaSql: string): Promise<{ statements: SqlStatement[]; ms: number }> {
  const statements = await splitStatements(schemaSql, "Schema SQL");
  const res = await runStatements(sb, statements);
  if (res.failed) {
    throw new SchemaApplyError(res.failed.index + 1, res.failed.sql, res.failed.error ?? "failed");
  }
  return { statements, ms: res.totalMs };
}

/** Extensions the PGlite sandbox can install (see CONTRIB in sandbox/pglite-worker.mjs). */
export const SANDBOX_EXTENSIONS = ["pg_trgm", "citext", "uuid-ossp", "pgcrypto", "hstore", "ltree", "btree_gin", "btree_gist", "cube", "earthdistance", "fuzzystrmatch", "unaccent", "intarray", "tablefunc", "seg", "isn", "bloom"];

function extensionHint(reason: string): string {
  const m = /extension "([^"]+)" is not available/.exec(reason);
  if (!m) return "";
  return ` — the PGlite sandbox bundles ${SANDBOX_EXTENSIONS.join(", ")}; "${m[1]}" is not among them, so remove the statements and columns that depend on it to audit the rest of the schema.`;
}

export class SchemaApplyError extends Error {
  constructor(
    readonly statementNumber: number,
    readonly statement: string,
    reason: string
  ) {
    super(`Schema SQL statement ${statementNumber} failed: ${reason}${extensionHint(reason)}`);
    this.name = "SchemaApplyError";
  }
}
