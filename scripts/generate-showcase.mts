/**
 * Records the three preset audits with the real engine and writes them to
 * src/lib/showcase/<presetId>.json. Those recordings are what the landing page, /scenarios,
 * the playground's initial state and the preset permalinks show, so every number there was
 * measured by the same closed loop a live run executes.
 *
 *   npx tsx scripts/generate-showcase.mts            # all presets
 *   npx tsx scripts/generate-showcase.mts fintech-ledger-migration
 *
 * Runs on the deterministic engine by default (no LLM key needed, reproducible). Numbers vary
 * slightly between machines and runs — they are measurements, not constants.
 *
 *   npx tsx scripts/generate-showcase.mts --llm                 # agents on the keys in .env.local
 *   npx tsx scripts/generate-showcase.mts --llm --out=tmp/shots # write somewhere else to compare first
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const flags = process.argv.slice(2).filter((a) => a.startsWith("--"));
const useLlm = flags.includes("--llm");
if (useLlm) {
  // Keys are read by the server config from the environment; this script never prints them.
  try {
    process.loadEnvFile(path.resolve(".env.local"));
  } catch {
    // no .env.local: the keys have to be in the environment already
  }
  process.env.SP_LLM_MODE = "auto";
} else {
  process.env.SP_LLM_MODE = "off";
}
process.env.SP_DB_PATH = path.join(os.tmpdir(), `schemapilot-showcase-${process.pid}.db`);

const SHOWCASE_IDS: Record<string, string> = {
  "flash-sale-lock": "rpt-flash-sale-01",
  "saas-analytics-bottleneck": "rpt-saas-analytics-02",
  "fintech-ledger-migration": "rpt-fintech-ledger-03",
};

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
const outFlag = flags.find((f) => f.startsWith("--out="))?.slice("--out=".length);
const budgetFlag = flags.find((f) => f.startsWith("--budget="))?.slice("--budget=".length);
const writeBudgetPct = budgetFlag ? Number.parseInt(budgetFlag, 10) : undefined;
if (budgetFlag && (!Number.isFinite(writeBudgetPct) || writeBudgetPct! < 10 || writeBudgetPct! > 200)) {
  throw new Error(`Invalid --budget value: ${budgetFlag} (expected 10-200)`);
}
const outDir = outFlag ? path.resolve(outFlag) : path.join(root, "src", "lib", "showcase");
fs.mkdirSync(outDir, { recursive: true });

const { PRESET_SCENARIOS } = await import("../src/lib/presets");
const { AuditRun } = await import("../src/server/orchestrator/run");
const { executeAudit, auditTitle } = await import("../src/server/orchestrator/pipeline");

const only = process.argv.slice(2).find((a) => !a.startsWith("--"));
let failed = 0;
// Written only after every preset has been measured: a dev server watching src/ recompiles when
// a recording changes, and that load would land in the middle of the next preset's benchmark.
const recorded: { file: string; json: string }[] = [];
for (const preset of PRESET_SCENARIOS) {
  if (only && preset.id !== only) continue;
  const id = SHOWCASE_IDS[preset.id];
  if (!id) throw new Error(`No showcase id for preset ${preset.id}`);
  const req = {
    presetId: preset.id,
    schemaSql: preset.schemaSql,
    migrationSql: preset.migrationSql,
    workloadSql: preset.workloadSql,
    prUrl: preset.samplePrUrl,
    ...(writeBudgetPct ? { writeBudgetPct } : {}),
  };
  const run = new AuditRun(id, auditTitle(req), preset.id);
  const t0 = Date.now();
  await executeAudit(run, req, null);
  const report = run.report;
  if (!report) {
    failed++;
    console.error(`✗ ${preset.id}: ${run.status} — ${run.error}`);
    continue;
  }
  // The preset already carries its SQL; keep the recording lean.
  delete report.inputs;
  recorded.push({ file: path.join(outDir, `${preset.id}.json`), json: `${JSON.stringify(report, null, 1)}\n` });
  const s = report.summary;
  console.log(
    `${report.status === "verified" ? "✓" : "◐"} ${preset.id} → ${id}: ${report.status}, ${report.iterations} iteration(s), ` +
      `${s.beforeReadMs} → ${s.afterReadMs} ms (${s.speedupMultiplier}x), write ${s.writeOverheadPct}%, ` +
      `${s.locksEliminated} hazard(s) fixed, ${report.rowsSeeded} rows, ${((Date.now() - t0) / 1000).toFixed(1)} s` +
      (useLlm ? `, ${report.mode}: ${(report.modelsUsed ?? []).join(" + ") || "no model answered"}, ${report.totalTokens} tokens` : "")
  );
}
for (const r of recorded) fs.writeFileSync(r.file, r.json);
// The temporary report store is still open (and locked on Windows); remove it best-effort.
for (const suffix of ["", "-wal", "-shm"]) {
  try {
    fs.rmSync(process.env.SP_DB_PATH + suffix, { force: true });
  } catch {
    // left for the OS temp cleanup
  }
}
process.exit(failed ? 1 : 0);
