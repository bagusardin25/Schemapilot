/**
 * Records the three preset audits with the real engine and writes them to
 * src/lib/showcase/<presetId>.json. Those recordings are what the landing page, /scenarios,
 * the playground's initial state and the preset permalinks show, so every number there was
 * measured by the same closed loop a live run executes.
 *
 *   npx tsx scripts/generate-showcase.mts            # all presets
 *   npx tsx scripts/generate-showcase.mts fintech-ledger-migration
 *
 * Runs on the deterministic engine (no LLM key needed, reproducible). Numbers vary slightly
 * between machines and runs — they are measurements, not constants.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.SP_LLM_MODE = "off";
process.env.SP_DB_PATH = path.join(os.tmpdir(), `schemapilot-showcase-${process.pid}.db`);

const SHOWCASE_IDS: Record<string, string> = {
  "flash-sale-lock": "rpt-flash-sale-01",
  "saas-analytics-bottleneck": "rpt-saas-analytics-02",
  "fintech-ledger-migration": "rpt-fintech-ledger-03",
};

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
const outDir = path.join(root, "src", "lib", "showcase");
fs.mkdirSync(outDir, { recursive: true });

const { PRESET_SCENARIOS } = await import("../src/lib/presets");
const { AuditRun } = await import("../src/server/orchestrator/run");
const { executeAudit, auditTitle } = await import("../src/server/orchestrator/pipeline");

const only = process.argv[2];
let failed = 0;
for (const preset of PRESET_SCENARIOS) {
  if (only && preset.id !== only) continue;
  const id = SHOWCASE_IDS[preset.id];
  if (!id) throw new Error(`No showcase id for preset ${preset.id}`);
  const req = { presetId: preset.id, schemaSql: preset.schemaSql, migrationSql: preset.migrationSql, workloadSql: preset.workloadSql, prUrl: preset.samplePrUrl };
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
  fs.writeFileSync(path.join(outDir, `${preset.id}.json`), `${JSON.stringify(report, null, 1)}\n`);
  const s = report.summary;
  console.log(
    `${report.status === "verified" ? "✓" : "◐"} ${preset.id} → ${id}: ${report.status}, ${report.iterations} iteration(s), ` +
      `${s.beforeReadMs} → ${s.afterReadMs} ms (${s.speedupMultiplier}x), write ${s.writeOverheadPct}%, ` +
      `${s.locksEliminated} hazard(s) fixed, ${report.rowsSeeded} rows, ${((Date.now() - t0) / 1000).toFixed(1)} s`
  );
}
// The temporary report store is still open (and locked on Windows); remove it best-effort.
for (const suffix of ["", "-wal", "-shm"]) {
  try {
    fs.rmSync(process.env.SP_DB_PATH + suffix, { force: true });
  } catch {
    // left for the OS temp cleanup
  }
}
process.exit(failed ? 1 : 0);
