import type { AuditReport } from "@/lib/types";
import { bufferHeadline, readPhrase, writeHeadline } from "./audit-headline";

/**
 * The engine numbers the phases of a patch in the comments of its scripts ("-- Phase 1 · EXPAND",
 * "-- Phase 2 · BACKFILL", "-- Phase 3 · VALIDATE & CONTRACT"). Titles and download headers are
 * read from those comments, so the UI never numbers a phase differently from the SQL below it.
 */
const hasPhase = (sql: string, phase: number) => new RegExp(`^\\s*--\\s*Phase ${phase}\\b`, "m").test(sql);

/** "phase 1, expand"; plain "expand" for a script without a numbered phase (index builds only). */
export function expandPhaseLabel(expandSql: string): string {
  return hasPhase(expandSql, 1) ? "phase 1, expand" : "expand";
}

/** "phase 3, validate and contract"; with a backfill, "phases 2–3, backfill, validate and contract". */
export function contractPhaseLabel(contractSql: string): string {
  const backfill = hasPhase(contractSql, 2);
  const validate = hasPhase(contractSql, 3);
  if (backfill && validate) return "phases 2–3, backfill, validate and contract";
  if (backfill) return "phase 2, backfill";
  if (validate) return "phase 3, validate and contract";
  return "contract";
}

const signed = (n: number) => `${n >= 0 ? "+" : ""}${n}%`;

/** The measured figures of the run, in ASCII; says so when the audit had nothing to benchmark. */
function measuredLine(report: AuditReport): string {
  const s = report.summary;
  const parts = [
    readPhrase(report),
    bufferHeadline(report).measured ? `buffers ${signed(-s.bufferReductionPct)}` : null,
    writeHeadline(report).measured ? `write ${signed(s.writeOverheadPct)}` : null,
  ].filter((x): x is string => x !== null);
  return parts.length
    ? `Measured: ${parts.join(" | ")}`
    : "No workload was benchmarked: this run covers lock safety, the migrated data and the rollback";
}
const upperFirst = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const commentOut = (sql: string) =>
  sql
    .trim()
    .split(/\r?\n/)
    .map((line) => `-- ${line}`)
    .join("\n");

/**
 * The downloadable .sql file of a patch. Only the forward scripts are executable: the rollback
 * is written as comments, so running the file (psql -f) applies the migration and stops there.
 */
export function sqlBundle(report: AuditReport): string {
  const expand = report.expandMigrationSql.trim();
  const contract = report.contractMigrationSql.trim();
  const rollback = report.rollbackSql.trim();

  const out = [
    `-- SchemaPilot ${report.status === "partial" ? "partial (not fully verified)" : "verified"} migration bundle (${report.id})`,
    `-- ${measuredLine(report)}`,
    "--",
    ...(expand || contract
      ? [
          "-- Running this file applies the forward migration only. The rollback at the end is",
          "-- commented out and is not executed.",
        ]
      : ["-- No forward script was generated for this run."]),
  ];
  if (expand) out.push("", `-- ---- ${upperFirst(expandPhaseLabel(expand))} ----`, expand);
  if (contract) out.push("", `-- ---- ${upperFirst(contractPhaseLabel(contract))} ----`, contract);
  out.push(
    "",
    "-- ---- Rollback · COMMENTED OUT, NOT EXECUTED ----",
    ...(rollback
      ? [
          "-- Run it only to revert the migration above. To use it, remove the leading \"-- \" from",
          "-- every line between the two markers and execute those statements on their own.",
          "-- ---- rollback: begin ----",
          commentOut(rollback),
          "-- ---- rollback: end ----",
        ]
      : ["-- No rollback script was generated for this run."]),
    ""
  );
  return out.join("\n");
}
