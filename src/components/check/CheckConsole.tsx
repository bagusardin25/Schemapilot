"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { ArrowRight, Check, Square, TriangleAlert } from "lucide-react";
import { MAX_PASTE_BYTES, type CheckRequest, type RunStage } from "@/lib/checks";
import { cn } from "@/lib/utils";
import { ActivityList } from "./ActivityList";
import { CheckReportView, Gates } from "./CheckReportView";
import { ProjectForm } from "./ProjectForm";
import { useCheck, type CheckState } from "./useCheck";

export interface SampleCard {
  id: string;
  title: string;
  about: string;
  mistake: string;
}

const STEPS: { stage: RunStage; label: string; doing: string }[] = [
  { stage: "read", label: "Read", doing: "Reading the migrations" },
  { stage: "rebuild", label: "Rebuild", doing: "Rebuilding the database in a sandbox" },
  { stage: "populate", label: "Move in", doing: "Signing up Alice and Sam and filling every table" },
  { stage: "break_in", label: "Break in", doing: "Trying to reach Alice's data as somebody else" },
  { stage: "judge", label: "Judge", doing: "Working out which open doors are a mistake" },
  { stage: "repair", label: "Repair", doing: "Writing the rules that close them" },
  { stage: "prove", label: "Prove", doing: "Breaking in again, and checking that the app still works" },
];

/** Keeps the address in step with what is on screen, so a reload or a shared link does the same. */
function remember(r: CheckRequest | null) {
  const q = new URLSearchParams();
  if (r?.repo) q.set("repo", r.repo);
  if (r?.sample) q.set("sample", r.sample);
  if (r?.signup) q.set("signup", r.signup);
  window.history.replaceState(null, "", q.size ? `/check?${q}` : "/check");
}

export function CheckConsole({ samples }: { samples: SampleCard[] }) {
  const params = useSearchParams();
  const { state, start, reset } = useCheck();
  const top = useRef<HTMLDivElement>(null);
  const first = useRef(params);

  const run = (request: CheckRequest) => {
    remember(request);
    top.current?.scrollIntoView({ block: "start" });
    void start(request);
  };

  // /check?repo=…&autorun=1 starts by itself. The timer lets React's double mount in development pass.
  useEffect(() => {
    const q = first.current;
    const repo = q.get("repo") ?? undefined;
    const sample = q.get("sample") ?? undefined;
    const answer = q.get("signup");
    if (q.get("autorun") !== "1" || !(repo || sample)) return;
    const timer = setTimeout(() => {
      const request: CheckRequest = { ...(sample ? { sample } : { repo }), signup: answer === "open" || answer === "closed" ? answer : undefined };
      remember(request);
      void start(request);
    }, 0);
    return () => clearTimeout(timer);
  }, [start]);

  const again = () => {
    reset();
    remember(null);
  };

  return (
    <div ref={top} className="mx-auto max-w-6xl scroll-mt-20 px-4 pb-8 pt-10 sm:px-6 sm:pt-14 lg:px-8">
      {state.phase === "idle" || state.phase === "failed" ? (
        <Start samples={samples} initialRepo={state.request?.repo ?? params.get("repo") ?? ""} error={state.error} onRun={run} />
      ) : state.phase === "running" ? (
        <Running state={state} onStop={again} />
      ) : (
        state.report && (
          <CheckReportView
            report={state.report}
            onAnswer={(signup) => state.request && run({ ...state.request, signup })}
            actions={
              <>
                {state.saved && (
                  <Link href={`/reports/${state.report.id}`} className="btn-secondary min-h-10 px-4 py-2 text-[13px]">
                    Open as a report
                  </Link>
                )}
                <button type="button" onClick={again} className="btn-secondary min-h-10 px-4 py-2 text-[13px]">
                  Check another project
                </button>
              </>
            }
          />
        )
      )}
    </div>
  );
}

function Start({ samples, initialRepo, error, onRun }: { samples: SampleCard[]; initialRepo: string; error: string | null; onRun: (r: CheckRequest) => void }) {
  const [signup, setSignup] = useState<"" | "open" | "closed">("");
  const answer = signup || undefined;
  return (
    <div className="mx-auto max-w-3xl">
      <h1 className="metallic-heading text-[38px] sm:text-[54px]">Check a project</h1>
      <p className="mt-4 max-w-2xl text-base leading-relaxed text-fg-muted">
        Paste the GitHub link of a Supabase project. Only its migration files are read; nothing ever connects to your live database.
      </p>

      {error && (
        <div role="alert" className="tone-bad tinted mt-7 flex gap-3 rounded-lg p-4 text-sm leading-relaxed text-fg">
          <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-bad" aria-hidden="true" />
          <p className="wrap-anywhere min-w-0">{error}</p>
        </div>
      )}

      <ProjectForm key={initialRepo} initial={initialRepo} onSubmit={(repo) => onRun({ repo, signup: answer })} className="mt-8" />

      <fieldset className="mt-5">
        <legend className="text-sm text-fg">Can anybody create an account in this app?</legend>
        <div className="mt-2.5 flex flex-wrap gap-2">
          {(
            [
              ["", "Not sure"],
              ["open", "Yes"],
              ["closed", "No, invitation only"],
            ] as const
          ).map(([value, label]) => (
            <label
              key={label}
              className={cn(
                "inline-flex min-h-10 cursor-pointer items-center rounded-lg border px-3.5 text-[13px] transition-colors has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-focus",
                signup === value ? "border-fg/50 bg-fg/[0.07] font-medium text-fg" : "border-line-strong text-fg-muted hover:text-fg"
              )}
            >
              <input type="radio" name="signup" value={value} checked={signup === value} onChange={() => setSignup(value)} className="sr-only" />
              {label}
            </label>
          ))}
        </div>
      </fieldset>

      <PasteSql onRun={(sql) => onRun({ sql, signup: answer })} />

      <section aria-labelledby="examples-heading" className="mt-14">
        <div className="flex items-baseline justify-between gap-4 border-b border-line pb-3">
          <h2 id="examples-heading" className="text-[15px] font-medium text-fg">
            Or watch it break into an example
          </h2>
          <Link href="/examples" className="link-quiet shrink-0 rounded text-[13px]">
            About the examples
          </Link>
        </div>
        <ul>
          {samples.map((s) => (
            <li key={s.id} className="border-b border-line">
              <button type="button" onClick={() => onRun({ sample: s.id })} className="group flex w-full items-center gap-4 rounded py-4 text-left">
                <span className="min-w-0 flex-1">
                  <span className="block text-[15px] font-medium text-fg">{s.title}</span>
                  <span className="mt-0.5 block text-sm text-fg-muted">{s.about}</span>
                </span>
                <span className="hidden shrink-0 text-[13px] text-fg-subtle sm:block">{s.mistake}</span>
                <ArrowRight className="h-4 w-4 shrink-0 text-fg-subtle transition-transform duration-200 group-hover:translate-x-0.5" aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      </section>
      <p className="mt-6 text-[13px] leading-relaxed text-fg-subtle">Check projects that are yours or that you look after. The result stays in this browser; the server does not keep it.</p>
    </div>
  );
}

function PasteSql({ onRun }: { onRun: (sql: string) => void }) {
  const [sql, setSql] = useState("");
  const [error, setError] = useState<string | null>(null);
  function submit(e: FormEvent) {
    e.preventDefault();
    if (!sql.trim()) return setError("Paste the SQL of your migrations first.");
    if (new Blob([sql]).size > MAX_PASTE_BYTES) return setError(`That is more than ${MAX_PASTE_BYTES / 1_000_000} MB of SQL.`);
    onRun(sql);
  }
  return (
    <details className="mt-6 rounded-lg border border-line bg-surface px-4 py-3">
      <summary className="rounded text-sm text-fg">Private project? Paste the SQL instead</summary>
      <form onSubmit={submit} className="mt-3 pb-1" noValidate>
        <label htmlFor="paste-sql" className="text-[13px] leading-relaxed text-fg-muted">
          All your migrations, oldest first, or the output of <code className="font-mono-code text-[12.5px] text-fg">supabase db dump</code>.
        </label>
        <textarea
          id="paste-sql"
          value={sql}
          onChange={(e) => {
            setSql(e.target.value);
            setError(null);
          }}
          rows={9}
          spellCheck={false}
          aria-invalid={error ? true : undefined}
          aria-describedby="paste-error"
          placeholder="create table public.orders ( … );"
          className="field mt-2.5 block resize-y px-3 py-2.5 font-mono-code text-[12.5px] leading-6"
        />
        <p id="paste-error" role="alert" className={cn("mt-2 text-[13px] text-bad", !error && "sr-only")}>
          {error}
        </p>
        <button type="submit" className="btn-secondary mt-3 min-h-10 px-4 text-[13px]">
          Check this SQL
        </button>
      </form>
    </details>
  );
}

function Running({ state, onStop }: { state: CheckState; onStop: () => void }) {
  const at = Math.max(0, STEPS.findIndex((s) => s.stage === state.stage));
  const doing = state.queue ? `Waiting for a free sandbox, number ${state.queue} in line` : STEPS[at].doing;
  return (
    <div className="mx-auto max-w-3xl">
      <p className="wrap-anywhere text-[13px] text-fg-subtle">{state.title || "Starting"}</p>
      <h1 className="display-serif mt-3 text-[clamp(2rem,4vw,3rem)] leading-[1.08]" aria-live="polite">
        {doing}
        <span aria-hidden="true">…</span>
      </h1>

      <ol className="mt-8 grid grid-cols-7 gap-1.5" aria-label={`Step ${at + 1} of ${STEPS.length}: ${STEPS[at].label}`}>
        {STEPS.map((s, i) => (
          <li key={s.stage} className="min-w-0">
            <span className={cn("block h-0.5 rounded-full transition-colors duration-300", i < at ? "bg-fg-muted" : i === at ? "dot-live bg-accent" : "bg-line-strong")} />
            <span className={cn("mt-2 hidden items-center gap-1 text-xs sm:flex", i > at ? "text-fg-faint" : i === at ? "text-fg" : "text-fg-muted")}>
              {i < at && <Check className="h-3 w-3 shrink-0" aria-hidden="true" />}
              <span className="truncate">{s.label}</span>
            </span>
          </li>
        ))}
      </ol>

      <div className="mt-10 border-t border-line pt-6">
        {state.source?.kind === "repo" && (
          <p className="mb-4 text-[13px] text-fg-muted">
            {state.source.files} migration files in <span className="wrap-anywhere font-mono-code text-fg">{state.source.folder}</span>
          </p>
        )}
        {state.aiNote && <p className="mb-4 text-[13px] text-fg-muted">{state.aiNote}</p>}
        <ActivityList notes={state.notes} live />
      </div>
      {state.gates && (
        <div className="feed-in mt-6">
          {state.gates.iteration > 1 && <p className="mb-3 text-[13px] text-fg-muted">Attempt {state.gates.iteration}</p>}
          <Gates gates={state.gates.gates} />
        </div>
      )}
      <button type="button" onClick={onStop} className="btn-secondary mt-10 min-h-10 px-4 text-[13px]">
        <Square className="h-3 w-3 text-fg-subtle" aria-hidden="true" />
        Stop
      </button>
    </div>
  );
}
