"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ArrowLeft, Info } from "lucide-react";
import { BRAND } from "@/lib/brand";
import type { CheckReport } from "@/lib/checks";
import { loadLocalCheck } from "@/lib/local-checks";
import { CheckReportView, RerunLink } from "./CheckReportView";

/** /reports/[id] for a check this browser ran. The server knows nothing about it. */
export function SavedReport({ id }: { id: string }) {
  // undefined: not looked up yet (localStorage exists only after hydration).
  const [report, setReport] = useState<CheckReport | null | undefined>(undefined);
  useEffect(() => setReport(loadLocalCheck(id)), [id]);
  useEffect(() => {
    if (report) document.title = `${report.title} | ${BRAND.name}`;
  }, [report]);

  if (report) {
    return (
      <ReportFrame>
        <p className="mb-10 flex items-start gap-2.5 rounded-lg border border-line bg-surface-2 px-4 py-3 text-sm text-fg-muted">
          <Info className="mt-0.5 h-4 w-4 shrink-0 text-fg-subtle" aria-hidden="true" />
          <span>This report describes open doors, so it is kept only in this browser. The link does not work for anybody else.</span>
        </p>
        <CheckReportView report={report} actions={<RerunLink report={report} />} />
      </ReportFrame>
    );
  }
  return (
    <ReportFrame>
      <div className="mx-auto max-w-xl py-16 text-center" aria-live="polite">
        {report === undefined ? (
          <p className="text-sm text-fg-muted">Opening the report…</p>
        ) : (
          <>
            <h1 className="display-serif text-4xl">This report is not in this browser</h1>
            <p className="mt-4 text-sm leading-relaxed text-fg-muted">Reports stay with the person who ran the check, and only the last ten are kept. Run the check again to get a new one.</p>
            <div className="mt-7 flex flex-wrap justify-center gap-2.5">
              <Link href="/check" className="primary-cta inline-flex min-h-10 items-center px-4 text-[13px]">
                Check a project
              </Link>
              <Link href="/examples" className="btn-secondary min-h-10 px-4 text-[13px]">
                See an example
              </Link>
            </div>
          </>
        )}
      </div>
    </ReportFrame>
  );
}

export function ReportFrame({ children }: { children: React.ReactNode }) {
  return (
    <div className="mx-auto max-w-6xl px-4 pb-8 pt-8 sm:px-6 sm:pt-10 lg:px-8">
      <Link href="/check" className="mb-8 inline-flex min-h-10 items-center gap-1.5 rounded text-[13px] font-medium text-fg-muted transition-colors hover:text-fg">
        <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
        Check a project
      </Link>
      {children}
    </div>
  );
}
