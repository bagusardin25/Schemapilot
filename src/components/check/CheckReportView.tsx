import type { ReactNode } from "react";
import Link from "next/link";
import { Check, CircleHelp, Info, ShieldCheck, TriangleAlert, X } from "lucide-react";
import { headlineOf, openQuestions, rerunHref, settledQuestions, type CheckReport, type Said } from "@/lib/checks";
import type { GateResult } from "@/server/access/types";
import { cn, formatNum } from "@/lib/utils";
import { AccessTable } from "./AccessTable";
import { ActivityList } from "./ActivityList";
import { BreakInCard } from "./BreakInCard";
import { DownloadFix, FixSql } from "./FixSql";
import { FunctionList } from "./FunctionList";
import { Questions } from "./Questions";

export const GATE_NAME: Record<GateResult["gate"], string> = {
  closed: "The doors are shut",
  still_works: "The app still works",
  safe_to_ship: "Safe to ship",
};

function Section({ id, index, title, intro, children }: { id: string; index: number; title: string; intro?: ReactNode; children: ReactNode }) {
  return (
    <section aria-labelledby={id} className="mt-16">
      <h2 id={id} className="flex scroll-mt-24 items-baseline gap-3 border-b border-line pb-4">
        <span aria-hidden="true" className="font-mono-code text-xs text-fg-subtle">{String(index).padStart(2, "0")}</span>
        <span className="display-serif text-[1.625rem] leading-tight sm:text-[1.875rem]">{title}</span>
      </h2>
      {intro && <p className="mt-4 max-w-2xl text-sm leading-relaxed text-fg-muted">{intro}</p>}
      <div className="mt-6">{children}</div>
    </section>
  );
}

const source = (r: CheckReport) => (r.source.kind === "repo" ? `${r.source.repo} at ${r.source.sha.slice(0, 7)}` : r.source.kind === "sample" ? "Example project" : "Pasted SQL");

/**
 * The whole result. Used live on /check, for the recorded examples and for reports saved in this
 * browser. `onAnswer` runs the check again with the developer's answers; without it they travel
 * in a link to /check when the project can be loaded again.
 */
export function CheckReportView({ report, headingLevel = "h1", actions, onAnswer }: { report: CheckReport; headingLevel?: "h1" | "h2"; actions?: ReactNode; onAnswer?: (said: Said) => void }) {
  const head = headlineOf(report);
  const Heading = headingLevel;
  const proven = report.findings.filter((f) => f.sure);
  const open = openQuestions(report);
  // Who may sign up is one question, however many doors depend on it.
  const toAnswer = open.filter((f) => f.question !== "signup").length + Number(open.some((f) => f.question === "signup"));
  const asks = open.length + settledQuestions(report).length > 0;
  const accepted = report.accepted ?? [];
  const { rebuild, stats } = report;
  const skipped = rebuild.statements ? rebuild.issues.length : 0;
  let n = 0;
  const questions = () => (
    <Section
      id="questions"
      index={++n}
      title="Only you can answer"
      intro={proven.length ? "Not every open door is a mistake. These are not counted as problems. Your answers go into another run, which closes what should be closed and proves it." : undefined}
    >
      <Questions key={report.id} report={report} onAnswer={onAnswer} />
    </Section>
  );

  return (
    <article>
      <header className="border-b border-line pb-10">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <span className={cn("badge tinted", `tone-${head.tone}`)}>
            {head.tone === "ok" ? <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" /> : head.tone === "bad" ? <TriangleAlert className="h-3.5 w-3.5" aria-hidden="true" /> : <CircleHelp className="h-3.5 w-3.5" aria-hidden="true" />}
            {head.badge}
          </span>
          <span className="wrap-anywhere text-[13px] text-fg-subtle">
            {report.title}
            {report.source.kind !== "paste" && ` · ${source(report)}`}
          </span>
        </div>
        <Heading className="display-serif mt-5 max-w-3xl text-[clamp(2.1rem,4.4vw,3.5rem)] leading-[1.05] tracking-[-0.025em]">{head.title}</Heading>
        <p className="mt-5 max-w-2xl text-base leading-relaxed text-fg-muted">{head.text}</p>
        <ul className="mt-6 flex flex-wrap gap-x-5 gap-y-1.5 text-[13px] text-fg-subtle">
          <li>{formatNum(stats.tables)} table{stats.tables === 1 ? "" : "s"} rebuilt</li>
          <li>{formatNum(stats.attempts + stats.attemptsAfter)} requests tried</li>
          <li>{(stats.durationMs / 1000).toFixed(1)} s</li>
          <li>{stats.models.length ? stats.models.join(" and ") : "Rule engine, no AI model"}</li>
        </ul>
        <div className="mt-8 flex flex-wrap gap-2.5">
          {report.fixes.length > 0 && <DownloadFix report={report} label="Download the fix" primary />}
          {toAnswer > 0 && report.status !== "questions" && (
            <a href="#questions" className="btn-secondary min-h-10 px-4 py-2 text-[13px]">
              {toAnswer === 1 ? "Answer one question" : `Answer ${toAnswer} questions`}
            </a>
          )}
          {actions}
        </div>
      </header>

      {report.status === "questions" && questions()}

      <Section
        id="who-can-do-what"
        index={++n}
        title="Who can do what"
        intro={report.fixes.length ? "Every table in the project, as strangers found it and as the fix leaves it." : "Every table in the project, as strangers found it."}
      >
        <AccessTable report={report} />
        <FunctionList report={report} />
        {accepted.length > 0 && (
          <div className="mt-8 max-w-3xl">
            <h3 className="text-[15px] font-medium text-fg">Left open on purpose, as you said</h3>
            <ul className="mt-2 list-disc space-y-1 pl-5 text-sm leading-relaxed text-fg-muted marker:text-fg-faint">
              {accepted.map((a) => (
                <li key={a.id} className="wrap-anywhere">{a.title}</li>
              ))}
            </ul>
            {onAnswer && (
              <button type="button" onClick={() => onAnswer({})} className="btn-secondary mt-4 min-h-10 px-4 text-[13px]">
                Take my answers back
              </button>
            )}
          </div>
        )}
      </Section>

      {proven.length > 0 && (
        <Section id="ways-in" index={++n} title={proven.length === 1 ? "The way in" : "The ways in"} intro="Each one is a real request against the rebuilt database. Alice owns the row; somebody else is asking. All data is made up.">
          <ul>
            {proven.map((f) => (
              <BreakInCard key={f.id} finding={f} />
            ))}
          </ul>
          {report.fixes.length === 0 && <AppChanges changes={report.appChanges} />}
        </Section>
      )}

      {report.gates.length > 0 && (
        <Section id="proof" index={++n} title="Why you can trust the fix" intro="The fix is applied to the rebuilt project and everybody knocks again. No AI model has a say in these three answers.">
          <Gates gates={report.gates} />
          {report.iterations.length > 1 && (
            <p className="mt-4 text-[13px] leading-relaxed text-fg-muted">
              It took {report.iterations.length} attempts. The first draft was sent back: {report.iterations[0].failures[0]}
            </p>
          )}
        </Section>
      )}

      {report.fixes.length > 0 && (
        <Section id="the-fix" index={++n} title="The fix" intro="Add it to supabase/migrations, or paste it into the SQL editor of your project. The rollback restores the old rules exactly.">
          <ul className="mb-6 space-y-2 text-sm leading-relaxed text-fg-muted">
            {report.fixes.map((f) => (
              <li key={f.table} className="flex gap-3">
                <span className="shrink-0 font-mono-code text-[13px] leading-6 text-fg">{f.table}</span>
                <span className="min-w-0">{f.summary}</span>
              </li>
            ))}
          </ul>
          <FixSql report={report} />
          <AppChanges changes={report.appChanges} />
        </Section>
      )}

      {asks && report.status !== "questions" && questions()}

      <Section id="coverage" index={++n} title="What was checked">
        <div className="grid grid-cols-1 gap-x-12 gap-y-8 lg:grid-cols-2">
          <div className="min-w-0 space-y-4 text-sm leading-relaxed text-fg-muted">
            <p>
              {formatNum(rebuild.relevantApplied)} of {formatNum(rebuild.relevant)} statements that create tables, rules and permissions ran in the rebuilt database, from {rebuild.files} migration file{rebuild.files === 1 ? "" : "s"}.
              {report.unfilled.length > 0 && ` ${report.unfilled.length} table${report.unfilled.length === 1 ? "" : "s"} could not be filled with test rows and ${report.unfilled.length === 1 ? "was" : "were"} not judged: ${report.unfilled.map((u) => u.table).join(", ")}.`}
            </p>
            {report.broken.map((b) => (
              <p key={b.error} className="tone-amber tinted rounded-lg p-4">
                <span className="font-medium text-fg">A rule crashes, so nobody gets through, the owner included.</span> {b.tables.join(", ")}: {b.error}
              </p>
            ))}
            <p className="flex gap-2.5">
              <Info className="mt-1 h-3.5 w-3.5 shrink-0 text-fg-subtle" aria-hidden="true" />
              <span>
                {report.functions
                  ? "Tables, views and database functions called over the API are covered. Storage buckets and Edge Functions are not. A function that returns nothing but a total or a yes or no is not judged."
                  : "Tables and views are covered. Database functions called over the API, storage buckets and Edge Functions are not."}
              </span>
            </p>
            {skipped > 0 && (
              <details className="rounded-lg border border-line bg-surface px-4 py-3">
                <summary className="text-[13px] font-medium text-fg">
                  {skipped} statement{skipped === 1 ? "" : "s"} could not run here
                </summary>
                <ul className="mt-3 max-h-72 space-y-3 overflow-y-auto">
                  {rebuild.issues.slice(0, 40).map((i, k) => (
                    <li key={k} className="wrap-anywhere text-xs leading-relaxed">
                      <span className="text-fg-subtle">{i.path}</span>
                      <br />
                      <span className="text-fg-muted">{i.error}</span>
                    </li>
                  ))}
                </ul>
              </details>
            )}
            {report.source.kind === "repo" && report.source.warnings.map((w) => <p key={w}>{w}</p>)}
          </div>
          <div className="min-w-0">
            <h3 className="text-[13px] font-medium text-fg">Who did what</h3>
            <ActivityList notes={report.activity} className="mt-3" />
          </div>
        </div>
      </Section>
    </article>
  );
}

/** What permissions alone cannot settle. */
function AppChanges({ changes }: { changes: string[] }) {
  if (!changes.length) return null;
  return (
    <div className="tone-amber tinted mt-4 rounded-lg p-4">
      <h3 className="text-sm font-medium text-fg">Check this in your app&apos;s code</h3>
      <ul className="mt-1.5 list-disc space-y-1 pl-5 text-sm leading-relaxed text-fg-muted">
        {changes.map((c) => (
          <li key={c} className="wrap-anywhere">{c}</li>
        ))}
      </ul>
    </div>
  );
}

export function Gates({ gates }: { gates: GateResult[] }) {
  return (
    <ul className="grid grid-cols-1 divide-y divide-line rounded-xl border border-line bg-surface md:grid-cols-3 md:divide-x md:divide-y-0">
      {gates.map((g) => (
        <li key={g.gate} className="min-w-0 p-5">
          <div className="flex items-center justify-between gap-3">
            <h3 className="text-sm font-medium text-fg">{GATE_NAME[g.gate]}</h3>
            <span className={cn("badge tinted", g.passed ? "tone-ok" : "tone-bad")}>
              {g.passed ? <Check className="h-3 w-3" aria-hidden="true" /> : <X className="h-3 w-3" aria-hidden="true" />}
              {g.passed ? "Pass" : "Rejected"}
            </span>
          </div>
          <p className="mt-2.5 text-[13px] leading-relaxed text-fg-muted">{g.reason}</p>
        </li>
      ))}
    </ul>
  );
}

export function RerunLink({ report }: { report: CheckReport }) {
  const href = rerunHref(report);
  return href ? (
    <Link href={href} className="btn-secondary min-h-10 px-4 py-2 text-[13px]">
      Run it live
    </Link>
  ) : null;
}
