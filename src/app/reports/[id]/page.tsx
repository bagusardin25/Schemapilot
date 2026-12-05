import type { Metadata } from "next";
import { PRESET_SCENARIOS } from "@/lib/presets";
import type { AuditReport } from "@/lib/types";
import { reportStore } from "@/server/store";
import { formatNum } from "@/lib/utils";
import { ReportView, type ReportSource } from "@/components/report/ReportView";
import { LocalReport } from "@/components/report/LocalReport";

type ReportPageProps = {
  params: Promise<{ id: string }>;
};

/**
 * Audits saved by the backend first, then the presets' recorded showcase reports. Anything
 * else is looked up in the visitor's browser (see LocalReport).
 */
function loadReport(id: string): { report: AuditReport; source: Exclude<ReportSource, "local"> } | null {
  const stored = /^[A-Za-z0-9_-]{6,64}$/.test(id) ? reportStore().get(id) : null;
  if (stored) return { report: stored, source: "audit" };
  const showcase = PRESET_SCENARIOS.find((p) => p.report.id === id || p.id === id);
  return showcase ? { report: showcase.report, source: "showcase" } : null;
}

export async function generateMetadata({ params }: ReportPageProps): Promise<Metadata> {
  const { id } = await params;
  const found = loadReport(id);
  if (!found) return { title: "Proof Report", robots: { index: false } };
  const { report } = found;
  const verdict = report.status === "partial" ? "Partial proof" : "Verified proof";

  return {
    title: `${report.title} — Proof Report`,
    description: `${verdict}: ${report.summary.speedupMultiplier}x read speedup, ${report.summary.locksEliminated} blocking lock hazard(s) found, SHA-256 result-set equivalence across ${formatNum(report.rowsSeeded)} rows.`,
  };
}

export default async function ReportPermalinkPage({ params }: ReportPageProps) {
  const { id } = await params;
  const found = loadReport(id);
  if (!found) return <LocalReport id={id} />;
  return <ReportView report={found.report} source={found.source} />;
}
