"use client";

import { useId, useState, type ReactNode } from "react";
import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { openQuestions, rerunHref, settledQuestions, type Answer, type CheckReport, type FindingReport, type Said, type Signup } from "@/lib/checks";
import { Choice } from "./Choice";

const SIGNUP = [
  { value: "open", label: "Yes, anybody can sign up" },
  { value: "closed", label: "No, I invite people" },
] as const;
const DOOR = [
  { value: "close", label: "Close it" },
  { value: "keep", label: "Leave it open" },
] as const;

/**
 * The doors only the developer can judge. Their answers go into another run, which closes what
 * is a mistake and proves it. `onAnswer` starts that run here; without it the answers travel in
 * the link to /check, after the #, so they never reach a server log.
 */
export function Questions({ report, onAnswer }: { report: CheckReport; onAnswer?: (said: Said) => void }) {
  const id = useId();
  const [signup, setSignup] = useState<Signup | null>(null);
  const [answers, setAnswers] = useState<Record<string, Answer>>({});
  const open = openQuestions(report);
  const accounts = open.filter((f) => f.question === "signup");
  const doors = open.filter((f) => f.question !== "signup");
  const settled = settledQuestions(report);

  const asked = doors.length + (accounts.length ? 1 : 0);
  const given = Object.keys(answers).length + (signup ? 1 : 0);
  const said: Said = { signup: signup ?? report.signup, answers: { ...report.answers, ...answers } };
  const href = onAnswer ? null : rerunHref(report, said);
  const answerable = Boolean(onAnswer || href);
  const pick = (f: FindingReport) => (value: Answer) => setAnswers((a) => ({ ...a, [f.id]: value }));

  return (
    <div>
      {accounts.length > 0 && (
        <Question title="Can anybody create an account in this app?" detail="If so, every one of these is open to strangers:" items={accounts.map((f) => f.title)}>
          {answerable && <Choice name={`${id}-signup`} options={SIGNUP} value={signup} onChange={setSignup} />}
        </Question>
      )}
      {doors.map((f) => (
        <Question key={f.id} title={f.title} detail={f.cause}>
          {answerable && <Choice name={`${id}-${f.id}`} options={DOOR} value={answers[f.id] ?? null} onChange={pick(f)} />}
        </Question>
      ))}
      {settled.map((f) => (
        <Question key={f.id} title={f.title} detail="The fix shuts this door along with the others on this table. Say so if it was open on purpose.">
          {answerable && <Choice name={`${id}-${f.id}`} options={DOOR} value={answers[f.id] ?? "close"} onChange={pick(f)} />}
        </Question>
      ))}

      {answerable ? (
        <div className="flex flex-wrap items-center gap-x-5 gap-y-3 pt-6">
          {onAnswer || !given ? (
            <button type="button" disabled={!given} onClick={() => onAnswer?.(said)} className="primary-cta group inline-flex min-h-11 items-center gap-2 px-5 text-sm">
              Check again with my answers
              <ArrowRight className="h-4 w-4" aria-hidden="true" />
            </button>
          ) : (
            <Link href={href!} className="primary-cta group inline-flex min-h-11 items-center gap-2 px-5 text-sm">
              Check again with my answers
              <ArrowRight className="h-4 w-4" aria-hidden="true" />
            </Link>
          )}
          <p className="text-[13px] text-fg-subtle" aria-live="polite">
            {given ? `${given} answered. Whatever you leave out is asked again.` : asked === 1 ? "Pick an answer first." : asked ? "Pick at least one answer first." : ""}
          </p>
        </div>
      ) : (
        <p className="pt-6 text-sm leading-relaxed text-fg-muted">Pasted SQL is not kept. Paste it again on the check page and answer there.</p>
      )}
    </div>
  );
}

function Question({ title, detail, items, children }: { title: string; detail: string; items?: string[]; children: ReactNode }) {
  return (
    <fieldset className="grid min-w-0 grid-cols-1 gap-x-10 gap-y-4 border-b border-line py-6 first:pt-0 lg:grid-cols-12">
      <legend className="sr-only">{title}</legend>
      <div className="min-w-0 lg:col-span-8">
        <p className="wrap-anywhere text-[15px] font-medium leading-snug text-fg">{title}</p>
        <p className="wrap-anywhere mt-1.5 text-sm leading-relaxed text-fg-muted">{detail}</p>
        {items && (
          <ul className="mt-2 list-disc space-y-1 pl-5 text-sm leading-relaxed text-fg-muted marker:text-fg-faint">
            {items.map((t) => (
              <li key={t} className="wrap-anywhere">
                {t}
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="lg:col-span-4 lg:justify-self-end">{children}</div>
    </fieldset>
  );
}
