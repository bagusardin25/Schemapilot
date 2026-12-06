/**
 * Standalone CI/CLI entrypoint for SchemaPilot.
 *
 * Audits a PostgreSQL migration inside an ephemeral PGlite WASM sandbox (no running server or
 * external database required), writes a ready-to-post GitHub PR comment and zero-downtime SQL
 * bundle, and exits non-zero when the gates reject the migration.
 *
 * Examples:
 *   npm run audit:ci -- --schema db/schema.sql --migration db/migrations/0042.sql --workload queries/hot.sql
 *   npm run audit:ci -- --pr https://github.com/owner/repo/pull/42 --budget 25 --out-md review.md --out-sql patch.sql
 *   npm run audit:ci -- --preset flash-sale-lock --out-md review.md
 *
 * Exit codes:
 *   0  Verified (all 3 deterministic gates passed, or --allow-partial was passed)
 *   1  Partial proof (one or more gates rejected; safe to block PR merge)
 *   2  Invalid arguments, invalid SQL, or audit execution error
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";

const HELP = `SchemaPilot CI Audit

Usage:
  npm run audit:ci -- --schema <file> --migration <file> [--workload <file>] [options]
  npm run audit:ci -- --pr <github-pr-url> [options]
  npm run audit:ci -- --preset <preset-id> [options]

Options:
  --schema <path>       Path to the current schema DDL (.sql)
  --migration <path>    Path to the migration to audit (.sql)
  --workload <path>     Optional path to hot READ/WRITE queries (.sql)
  --pr <url>            Import SQL directly from a public GitHub pull request URL
  --preset <id>         Run one of the built-in presets (e.g. flash-sale-lock)
  --budget <pct>        Gate 3 write-cost budget percent (10-200, default 75)
  --rows <n>            Rows to seed in the largest table (1000-60000)
  --llm                 Enable configured LLM providers from environment (default: deterministic)
  --out-md <path>       Write the GitHub PR review comment (Markdown) to a file
  --out-sql <path>      Write the zero-downtime SQL bundle (rollback commented) to a file
  --out-json <path>     Write the full AuditReport JSON to a file
  --allow-partial       Exit 0 even if the audit ends with a partial proof
  -h, --help            Show this help message
`;

function parseArgs(argv: string[]) {
  const map = new Map<string, string | boolean>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") {
      map.set("help", true);
    } else if (a === "--llm" || a === "--allow-partial") {
      map.set(a.slice(2), true);
    } else if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 0) {
        map.set(a.slice(2, eq), a.slice(eq + 1));
      } else {
        const next = argv[i + 1];
        if (!next || next.startsWith("--")) throw new Error(`Missing value for ${a}`);
        map.set(a.slice(2), next);
        i++;
      }
    } else {
      throw new Error(`Unexpected argument: ${a}`);
    }
  }
  return map;
}

function str(args: Map<string, string | boolean>, key: string): string | undefined {
  const v = args.get(key);
  return typeof v === "string" ? v : undefined;
}

function readSqlFile(filePath: string, label: string): string {
  const abs = path.resolve(filePath);
  if (!fs.existsSync(abs)) throw new Error(`${label} file not found: ${abs}`);
  return fs.readFileSync(abs, "utf8");
}

function writeOut(filePath: string, content: string): void {
  const abs = path.resolve(filePath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, "utf8");
}

async function main(): Promise<number> {
  let args: Map<string, string | boolean>;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`Error: ${(e as Error).message}\n\n${HELP}`);
    return 2;
  }
  if (args.get("help")) {
    console.log(HELP);
    return 0;
  }

  // Configure env before importing config-dependent modules.
  process.env.SP_LLM_MODE = args.get("llm") ? "auto" : "off";
  const rowsFlag = str(args, "rows");
  if (rowsFlag) {
    const rows = Number.parseInt(rowsFlag, 10);
    if (!Number.isFinite(rows) || rows < 1000 || rows > 60_000) {
      console.error("Error: --rows must be an integer between 1000 and 60000.");
      return 2;
    }
    process.env.SP_DEFAULT_ROWS = String(rows);
  }
  const tmpDb = path.join(os.tmpdir(), `schemapilot-ci-${process.pid}-${randomBytes(4).toString("hex")}.db`);
  process.env.SP_DB_PATH = tmpDb;

  const budgetFlag = str(args, "budget");
  let writeBudgetPct: number | undefined;
  if (budgetFlag) {
    const b = Number.parseInt(budgetFlag, 10);
    if (!Number.isFinite(b) || b < 10 || b > 200) {
      console.error("Error: --budget must be an integer between 10 and 200.");
      return 2;
    }
    writeBudgetPct = b;
  }

  const [{ PRESET_SCENARIOS }, { importPullRequest }, { AuditRun }, { executeAudit, auditTitle }, { sqlBundle }, { splitStatements }, { parseWorkload }] =
    await Promise.all([
      import("../src/lib/presets"),
      import("../src/server/github"),
      import("../src/server/orchestrator/run"),
      import("../src/server/orchestrator/pipeline"),
      import("../src/components/report/patch-sql"),
      import("../src/server/sql/parser"),
      import("../src/server/sql/workload"),
    ]);

  let schemaSql = "";
  let migrationSql = "";
  let workloadSql = "";
  let presetId: string | undefined;
  let prUrl: string | undefined;

  const prFlag = str(args, "pr");
  const presetFlag = str(args, "preset");
  const schemaFlag = str(args, "schema");
  const migrationFlag = str(args, "migration");
  const workloadFlag = str(args, "workload");

  try {
    if (prFlag) {
      const imported = await importPullRequest(prFlag);
      schemaSql = imported.schemaSql;
      migrationSql = imported.migrationSql;
      workloadSql = imported.workloadSql;
      prUrl = imported.prUrl;
      presetId = imported.presetId;
      for (const w of imported.warnings) console.error(`[warn] ${w}`);
    } else if (presetFlag) {
      const preset = PRESET_SCENARIOS.find((p) => p.id === presetFlag);
      if (!preset) {
        console.error(`Error: unknown preset "${presetFlag}". Available: ${PRESET_SCENARIOS.map((p) => p.id).join(", ")}`);
        return 2;
      }
      schemaSql = preset.schemaSql;
      migrationSql = preset.migrationSql;
      workloadSql = preset.workloadSql;
      presetId = preset.id;
    } else if (schemaFlag && migrationFlag) {
      schemaSql = readSqlFile(schemaFlag, "Schema");
      migrationSql = readSqlFile(migrationFlag, "Migration");
      if (workloadFlag) workloadSql = readSqlFile(workloadFlag, "Workload");
    } else {
      console.error(`Error: provide --schema & --migration, --pr <url>, or --preset <id>.\n\n${HELP}`);
      return 2;
    }

    // Pre-parse SQL so syntax errors return exit code 2 cleanly.
    const schemaStmts = await splitStatements(schemaSql, "Schema DDL");
    const migStmts = await splitStatements(migrationSql, "Migration SQL");
    await parseWorkload(workloadSql);
    if (!schemaStmts.length) throw new Error("Schema DDL contains no SQL statements.");
    if (!migStmts.length) throw new Error("Migration SQL contains no SQL statements.");
  } catch (e) {
    console.error(`Input error: ${(e as Error).message}`);
    return 2;
  }

  const req = { presetId, schemaSql, migrationSql, workloadSql, prUrl, writeBudgetPct };
  const id = `ci-${randomBytes(5).toString("base64url")}`;
  const run = new AuditRun(id, auditTitle(req), presetId);

  try {
    await executeAudit(run, req, null);
  } finally {
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        fs.rmSync(tmpDb + suffix, { force: true });
      } catch {
        // best-effort temp cleanup
      }
    }
  }

  const report = run.report;
  if (!report) {
    console.error(`Audit failed (${run.status}): ${run.error ?? "unknown error"}`);
    return 2;
  }

  const outMd = str(args, "out-md");
  const outSql = str(args, "out-sql");
  const outJson = str(args, "out-json");
  if (outMd) writeOut(outMd, `${report.prReviewMarkdown.trim()}\n`);
  if (outSql) writeOut(outSql, sqlBundle(report));
  if (outJson) writeOut(outJson, `${JSON.stringify(report, null, 2)}\n`);

  const verified = report.status !== "partial";
  const badge = verified ? "VERIFIED" : "PARTIAL (BLOCKED)";
  const s = report.summary;
  console.log(
    `[SchemaPilot] ${badge} · id=${report.id} · iterations=${report.iterations}/${report.maxIterations} · ` +
      `locks=${s.locksEliminated}→${report.remainingHazards ?? (verified ? 0 : "?")} · ` +
      `read=${s.speedupMultiplier}x · write=${s.writeOverheadPct >= 0 ? "+" : ""}${s.writeOverheadPct}% · ` +
      `rows=${report.rowsSeeded} · ${(report.totalDurationMs / 1000).toFixed(2)}s`
  );
  if (!outMd) {
    console.log("\n" + report.prReviewMarkdown.trim());
  }

  if (!verified && !args.get("allow-partial")) return 1;
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((e) => {
    console.error(`Fatal error: ${(e as Error).message}`);
    process.exit(2);
  });
