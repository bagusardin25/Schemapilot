"use client";

import React from "react";
import { Download } from "lucide-react";
import type { AuditReport } from "@/lib/types";
import { sqlBundle } from "./patch-sql";

/** Downloads a report's verified forward migration SQL bundle (with rollback commented out). */
export function DownloadSqlButton({ report }: { report: AuditReport }) {
  function handleDownload() {
    const blob = new Blob([sqlBundle(report)], { type: "text/sql;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${report.id}-${report.status === "partial" ? "partial" : "verified"}.sql`;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <button type="button" onClick={handleDownload} className="btn-secondary min-h-10 px-4 py-2 text-[13px]">
      <Download className="h-3.5 w-3.5 text-fg-subtle" aria-hidden="true" />
      <span>Download .sql</span>
    </button>
  );
}
