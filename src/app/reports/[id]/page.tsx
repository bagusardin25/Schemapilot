import type { Metadata } from "next";
import { PRESET_SCENARIOS } from "@/lib/presets";
import type { AuditReport } from "@/lib/types";
import { reportStore } from "@/server/store";
import { formatNum } from "@/lib/utils";
import { ReportView, type ReportSource } from "@/components/report/ReportView";
import { LocalReport } from "@/components/report/LocalReport";
import { readPhrase } from "@/components/report/headline";

type ReportPageProps = {
  params: Promise<{ id: string }>;
};

/**
 * Audits saved by the backend first, then the presets' recorded showcase reports. Anything
 * else is looked up in the visitor's browser (see LocalReport).
 *
 * A store that is not durable (the in-memory map, or any store on a serverless host) loses the
 * report with its instance, so a hit there is marked "memory": the page then says the link
 * cannot be shared instead of offering to copy it.
 */
function loadReport(id: string): { report: AuditReport; source: Exclude<ReportSource, "local"> } | null {
  const store = /^[A-Za-z0-9_-]{6,64}$/.test(id) ? reportStore() : null;
  const stored = store?.get(id) ?? null;
  if (stored) return { report: stored, source: store?.durable ? "audit" : "memory" };
  const showcase = PRESET_SCENARIOS.find((p) => p.report.id === id || p.id === id);
  return showcase ? { report: showcase.report, source: "showcase" } : null;
}

export async function generateMetadata({ params }: ReportPageProps): Promise<Metadata> {
  const { id } = await params;
  const found = loadReport(id);
  if (!found) return { title: "Proof Report", robots: { index: false } };
  const { report } = found;
  const verdict = report.status === "partial" ? "Partial proof" : "Verified proof";
  const read = readPhrase(report);

  return {
    title: `${report.title} — Proof Report`,
    description: `${verdict}: ${read ? `${read}, ` : ""}${report.summary.locksEliminated} blocking lock hazard(s) fixed, ${read ? "SHA-256 result-set equivalence" : "migrated data and rollback verified"} across ${formatNum(report.rowsSeeded)} rows.`,
  };
}

export default async function ReportPermalinkPage({ params }: ReportPageProps) {
  const { id } = await params;
  const found = loadReport(id);
  if (!found) return <LocalReport id={id} />;
  return <ReportView report={found.report} source={found.source} />;
}
