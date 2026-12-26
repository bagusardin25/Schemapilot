import type { Metadata } from "next";
import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { AccessCell } from "@/components/check/AccessCell";
import { FunctionRow } from "@/components/check/FunctionList";
import { OP_LABEL, cellOf, sortTables, type CheckReport } from "@/lib/checks";
import { SAMPLES } from "@/lib/samples";
import { recordedReport } from "@/lib/samples/recorded";
import type { Op } from "@/server/access/types";

export const metadata: Metadata = {
  title: "Examples",
  description: "Four small apps that leak, each with the mistake behind it, the break-in and the fix. One click runs the check live.",
};

const OPS: Op[] = ["read", "change", "delete", "add"];

/** Only the tables with an open door, before and after. */
function OpenDoors({ report }: { report: CheckReport }) {
  const tables = sortTables(report).filter((t) => report.findings.some((f) => f.sure && f.table === t.table));
  const functions = (report.functions ?? []).filter((f) => f.verdict === "bad");
  // Every table is locked: the doors are the functions.
  if (!tables.length) {
    return (
      <ul className="divide-y divide-line rounded-xl border border-line bg-surface">
        {functions.map((f) => (
          <FunctionRow key={f.fn} fn={f} report={report} link={false} />
        ))}
      </ul>
    );
  }
  return (
    <div className="overflow-x-auto rounded-xl border border-line bg-surface">
      <table className="w-full min-w-[33rem] table-fixed border-collapse text-left">
        <caption className="sr-only">Open doors in {report.title}, before and after the fix</caption>
        <thead>
          <tr className="border-b border-line text-xs text-fg-subtle">
            <th scope="col" className="w-[30%] px-4 py-2.5 font-normal">Table</th>
            {OPS.map((op) => (
              <th key={op} scope="col" className="px-2 py-2.5 font-normal">{OP_LABEL[op]}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {tables.map((t) => (
            <tr key={t.table} className="border-b border-line last:border-b-0">
              <th scope="row" className="wrap-anywhere px-4 py-3 align-top font-mono-code text-[12.5px] font-normal leading-6 text-fg">{t.table}</th>
              {OPS.map((op) => {
                const before = cellOf(t, op, "before", report.findings);
                const after = cellOf(t, op, "after", report.findings);
                return (
                  <td key={op} className="px-2 py-3 align-top">
                    <AccessCell cell={before} />
                    {before?.verdict === "bad" && (
                      <span className="mt-1 block">
                        <span className="sr-only">, after the fix: </span>
                        <AccessCell cell={after} closed={after?.verdict === "fine"} />
                      </span>
                    )}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function ExamplesPage() {
  return (
    <div className="mx-auto max-w-6xl px-4 pb-8 pt-14 sm:px-6 sm:pt-20 lg:px-8">
      <header className="max-w-2xl">
        <h1 className="metallic-heading text-[38px] sm:text-[54px]">Four apps that leak</h1>
        <p className="mt-5 text-base leading-relaxed text-fg-muted">
          We wrote them for this page, with mistakes that keep turning up in public projects. Running one rebuilds it and breaks in again, live.
        </p>
      </header>

      <div className="mt-14 border-t border-line">
        {SAMPLES.map((s) => {
          const report = recordedReport(s.id);
          const proven = report?.findings.filter((f) => f.sure) ?? [];
          return (
            <section key={s.id} aria-labelledby={`${s.id}-heading`} className="grid grid-cols-1 gap-x-12 gap-y-8 border-b border-line py-12 lg:grid-cols-12">
              <div className="min-w-0 lg:col-span-5">
                <h2 id={`${s.id}-heading`} className="display-serif text-[1.75rem] sm:text-[2rem]">{s.title}</h2>
                <p className="mt-3 text-[15px] text-fg">{s.about}</p>
                <p className="mt-3 text-[15px] leading-relaxed text-fg-muted">{s.story}</p>
                <div className="mt-7 flex flex-wrap items-center gap-x-5 gap-y-3">
                  <Link href={`/check?sample=${s.id}&autorun=1`} className="primary-cta inline-flex min-h-10 items-center px-4 text-[13px]">Break in live</Link>
                  <Link href={`/reports/${s.id}`} className="group inline-flex min-h-10 items-center gap-1.5 rounded text-[13px] text-fg">
                    <span className="link-quiet">Read the report</span>
                    <ArrowRight className="h-3.5 w-3.5 text-fg-subtle transition-transform duration-200 group-hover:translate-x-0.5" aria-hidden="true" />
                  </Link>
                </div>
              </div>
              {report && (
                <div className="min-w-0 lg:col-span-7">
                  <OpenDoors report={report} />
                  <p className="mt-3 text-[13px] text-fg-subtle">
                    {proven.length} ways in, {proven.filter((f) => f.fixed).length} closed by the fix. Red is before, green is after. Recorded run.
                  </p>
                </div>
              )}
            </section>
          );
        })}
      </div>
    </div>
  );
}
