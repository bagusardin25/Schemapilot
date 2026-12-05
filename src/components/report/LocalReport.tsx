"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ArrowLeft, FileQuestion } from "lucide-react";
import type { AuditReport } from "@/lib/types";
import { loadLocalReport } from "@/lib/local-reports";
import { ReportView } from "./ReportView";

/**
 * /reports/[id] for an id the server does not know: the report may still be saved in this
 * browser (serverless instances forget their reports), otherwise it is gone.
 */
export function LocalReport({ id }: { id: string }) {
  // undefined: not looked up yet (localStorage exists only after hydration).
  const [report, setReport] = useState<AuditReport | null | undefined>(undefined);

  useEffect(() => {
    setReport(loadLocalReport(id));
  }, [id]);

  useEffect(() => {
    if (report) document.title = `${report.title} — Proof Report | SchemaPilot`;
  }, [report]);

  if (report) return <ReportView report={report} source="local" />;

  return (
    <div className="relative py-12 sm:py-16">
      <div className="mx-auto max-w-3xl px-4 sm:px-6 lg:px-8">
        <Link
          href="/playground"
          className="inline-flex min-h-10 items-center gap-1.5 rounded text-[13px] font-medium text-fg-muted transition-colors hover:text-fg"
        >
          <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Playground</span>
        </Link>

        <div className="card mt-6 p-6 sm:p-8" aria-live="polite">
          {report === undefined ? (
            <p className="text-sm text-fg-muted">Looking for report <span className="font-mono-code">{id}</span>…</p>
          ) : (
            <>
              <FileQuestion className="h-7 w-7 text-fg-subtle" strokeWidth={1.5} aria-hidden="true" />
              <h1 className="display-serif mt-4 text-3xl">Report not found</h1>
              <p className="mt-3 text-sm leading-relaxed text-fg-muted">
                No report is stored under{" "}
                <code className="wrap-anywhere font-mono-code text-fg">{id}</code>. Audit
                reports are kept by the server only for a while and, otherwise, only in the browser that
                ran the audit. Run the audit again to get a fresh proof.
              </p>
              <div className="mt-5 flex flex-wrap gap-2.5">
                <Link href="/playground" className="primary-cta inline-flex min-h-10 items-center gap-2 px-4 py-2 text-[13px]">
                  <span>Open the playground</span>
                </Link>
                <Link href="/scenarios" className="btn-secondary inline-flex min-h-10 items-center px-4 py-2 text-[13px]">
                  Browse recorded proof reports
                </Link>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
