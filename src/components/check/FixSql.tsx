"use client";

import { useState } from "react";
import { Download } from "lucide-react";
import { BRAND } from "@/lib/brand";
import type { CheckReport } from "@/lib/checks";
import { cn } from "@/lib/utils";
import { SqlCodeBlock } from "@/components/ui/SqlCodeBlock";
import { TabList, tabPanelProps } from "@/components/ui/Tabs";

/** The name Supabase expects of a migration: a timestamp, then words. */
const fileName = (report: CheckReport, kind: "fix" | "rollback") => `${report.createdAt.replace(/\D/g, "").slice(0, 14)}_${kind === "fix" ? "close_open_access" : "undo_close_open_access"}.sql`;

export function fixFile(report: CheckReport, kind: "fix" | "rollback"): string {
  const head = kind === "fix" ? `-- Access fix for ${report.title}, written and tested by ${BRAND.name}.` : `-- Puts the access rules of ${report.title} back as they were before the fix by ${BRAND.name}.`;
  return `${head}\n-- Only access rules change; no data is touched.\n\nBEGIN;\n\n${kind === "fix" ? report.migration : report.rollback}\n\nCOMMIT;\n`;
}

export function DownloadFix({ report, kind = "fix", label, primary = false, className }: { report: CheckReport; kind?: "fix" | "rollback"; label: string; primary?: boolean; className?: string }) {
  function download() {
    const url = URL.createObjectURL(new Blob([fixFile(report, kind)], { type: "text/sql;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = fileName(report, kind);
    a.click();
    URL.revokeObjectURL(url);
  }
  return (
    <button type="button" onClick={download} className={cn(primary ? "primary-cta inline-flex items-center gap-2" : "btn-secondary", "min-h-10 px-4 py-2 text-[13px]", className)}>
      <Download className={cn("h-3.5 w-3.5", !primary && "text-fg-subtle")} aria-hidden="true" />
      <span>{label}</span>
    </button>
  );
}

const TABS = [
  { id: "fix", label: "Fix" },
  { id: "rollback", label: "Rollback" },
] as const;

export function FixSql({ report }: { report: CheckReport }) {
  const [tab, setTab] = useState<"fix" | "rollback">("fix");
  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <TabList idBase="fix-sql" label="SQL files" tabs={TABS} value={tab} onChange={setTab} />
        <DownloadFix report={report} kind={tab} label={tab === "fix" ? "Download the fix" : "Download the rollback"} />
      </div>
      <div {...tabPanelProps("fix-sql", tab)} className="mt-3">
        <SqlCodeBlock title={fileName(report, tab)} code={tab === "fix" ? report.migration : report.rollback} maxHeight="max-h-[460px]" />
      </div>
    </div>
  );
}
