import type { Metadata } from "next";
import Link from "next/link";
import { LiveHealthPanel } from "@/components/architecture/LiveHealthPanel";
import { SectionNav } from "@/components/architecture/SectionNav";
import { SqlCodeBlock } from "@/components/ui/SqlCodeBlock";
import { BRAND } from "@/lib/brand";
import { config } from "@/server/config";

export const metadata: Metadata = {
  title: "How it works",
  description: "A Supabase project rebuilt in an in-memory PostgreSQL, five people who knock on every door, two AI agents and three tests that no model takes part in.",
};

const SECTIONS = [
  {
    id: "sandbox",
    nav: "The sandbox",
    title: "A copy of the project, for a few seconds",
    body: "Every check starts a fresh PostgreSQL, compiled to WebAssembly and running in memory in its own worker thread. The parts of Supabase that migrations count on are recreated first: the API roles, the auth and storage schemas, and the functions that rules call. Then the project's own migrations run, statement by statement, in order.",
    specs: [
      ["Bad statements do not stop it", "A migration that needs something the sandbox lacks is skipped and listed in the report. If that leaves a table's rules incomplete, whatever was seen there counts as a question, never as a proven problem."],
      ["Permissions like the real thing", "Tables get the API permissions Supabase gives them. For migrations dated from 30 October 2026 on, that means none unless the migration grants them, as on the platform."],
      ["No way out", "There are no credentials and no connection to any live database. The sandbox is destroyed when the check ends."],
    ],
  },
  {
    id: "people",
    nav: "The people",
    title: "Five people knock on every door",
    body: "Accounts are created through the project's own signup triggers, so profiles and teams come into being the way they do in the app. Every table is filled with rows that belong to Alice, and with rows that belong to Sam. The two worlds never touch, so any time Sam reaches Alice's row, a rule let a stranger through.",
    specs: [
      ["A visitor", "Has no account, only the public key that ships with every app."],
      ["Sam, a stranger", "Has an account and rows of his own, and tries to reach Alice's. He also tries to raise his own role, plan or credits."],
      ["Functions are called too", "A database function can run with its creator's rights and skip every rule. Each one that the API offers is called as a visitor and as Sam. What counts is whether Alice's data came back or changed, not what the code looks like."],
      ["Alice, Tess and the server", "The owner, her teammate and the backend. What they can do today is what has to keep working tomorrow."],
    ],
  },
  {
    id: "agents",
    nav: "The agents",
    title: "Two models with narrow jobs",
    body: "The database can prove who gets in. It cannot know who should. That is the first model's job, and writing the repair is the second's. Rule-based code does both jobs first or as a backup, so a check always finishes, with or without a model.",
    specs: [
      ["Cartographer", "Reads names, columns and rules of the tables strangers can reach, and decides what each one is for. When it disagrees with the rule-based reading, the result becomes a question to the developer."],
      ["Repairer", "Gets the proven problems and the list of things that must keep working, and writes the smallest change per table. A rejected draft goes back with the exact reasons."],
      ["Everybody else is code", "Rebuilding, filling, breaking in, judging evidence and all three gates are deterministic. After two rejected drafts the rule engine writes the last one."],
    ],
  },
  {
    id: "gates",
    nav: "The three gates",
    title: "Three tests that no model takes part in",
    body: "The fix is applied to the rebuilt project and everybody knocks again. A table whose fix fails is taken out of the result, and the rest is tested again without it. Only what passed is offered for download.",
    specs: [
      ["The doors are shut", "Every request that got a stranger in before must fail now."],
      ["The app still works", "Everything the owner, the teammate and the server could rightly do before must still succeed."],
      ["Safe to ship", "Only access rules may change, checked with PostgreSQL's own parser against a short list of allowed statements. No door may open that was shut. The rollback must restore the old rules exactly."],
    ],
  },
  {
    id: "limits",
    nav: "Limits and privacy",
    title: "What it does not see, and what it forgets",
    body: "A clean result means that strangers stayed out of the tables, views and functions of these migrations. It is not a certificate for the whole app.",
    specs: [
      ["Not covered", "Storage buckets, Edge Functions, and differences between the migrations and the live database. A function that returns nothing but a total or a yes or no is not judged, and one with an open-ended loop is listed instead of called."],
      ["Not kept", "Reports describe open doors, so the server does not store them. They stay in the browser that ran the check."],
      ["Shared fairly", `${config.checksPerHour} checks per hour and visitor, the first ${config.aiChecksPerHour} with AI models. ${config.maxConcurrentChecks} run at a time, ${config.maxQueuedChecks} more can wait. A check stops after ${Math.round(config.checkTimeoutMs / 1000)} seconds.`],
    ],
  },
] satisfies { id: string; nav: string; title: string; body: string; specs: [string, string][] }[];

const STACK = [
  ["App", "Next.js 16.5, React 19, TypeScript"],
  ["Sandbox", "PGlite 0.6, PostgreSQL in WebAssembly"],
  ["Models", "AI SDK 7.1 with structured output, Zod 4.6"],
  ["Parser", "libpg-query, PostgreSQL's own grammar"],
];

const LOOP = `// src/server/access/check.ts, abridged
const results = await runProbes(sb, cat, buildProbes(cat, pop));       // knock on every door
const calls = await runCalls(sb, cat, pop, buildCalls(cat, pop));      // and call what skips the rules
const { intents } = await runCartographer(llm, cat, results, byRules); // what is each table for?
const { findings } = findLeaks(cat, pop, intents, results, answers);   // which open doors are wrong?

for (let i = 1; i <= 3 && open.length; i++) {
  // The model gets the first two tries; the last one always belongs to the rule engine.
  const written = llm.enabled && i < 3
    ? await runRepairer(llm, state, { tables: open, feedback, rotation: i - 1 })
    : { fixes: [] };
  const fixes = open.map((t) => written.fixes.find((f) => f.table === t) ?? repairWithRules(state, t));

  const proof = await verifyFixes(state, fixes);                       // three gates, no model
  if (proof.passed) break;
  feedback = reasonsPerTable(proof.failures);                          // sent back word for word
}`;

export default function ArchitecturePage() {
  return (
    <div className="mx-auto max-w-6xl px-4 pb-8 pt-14 sm:px-6 sm:pt-20 lg:px-8">
      <header className="max-w-3xl">
        <h1 className="metallic-heading text-[38px] sm:text-[54px]">How it works</h1>
        <p className="mt-5 text-base leading-relaxed text-fg-muted">
          {BRAND.name} answers one question by trying it: can somebody reach data that is not theirs? Everything that decides the answer is a real request to a
          real PostgreSQL.
        </p>
      </header>

      <dl className="mt-10 grid grid-cols-1 border-y border-line sm:grid-cols-2 lg:grid-cols-4">
        {STACK.map(([label, value], i) => (
          <div key={label} className={["py-4 sm:pr-6", i > 0 ? "border-t border-line sm:border-t-0" : "", i >= 2 ? "sm:border-t lg:border-t-0" : ""].join(" ")}>
            <dt className="text-xs text-fg-subtle">{label}</dt>
            <dd className="mt-1 text-sm text-fg">{value}</dd>
          </div>
        ))}
      </dl>

      <div className="mt-14 grid grid-cols-1 gap-10 lg:grid-cols-[190px_minmax(0,1fr)] lg:gap-14">
        <SectionNav items={[...SECTIONS.map((s, i) => ({ id: s.id, num: `0${i + 1}`, title: s.nav })), { id: "code", num: "06", title: "The loop in code" }, { id: "status", num: "07", title: "Live status" }]} />

        <div className="min-w-0">
          {SECTIONS.map((s) => (
            <section key={s.id} id={s.id} aria-labelledby={`${s.id}-heading`} className="scroll-mt-24 border-b border-line pb-12 pt-12 first:pt-0">
              <h2 id={`${s.id}-heading`} className="display-serif text-[1.75rem] sm:text-[2rem]">{s.title}</h2>
              <p className="mt-4 max-w-2xl text-[15px] leading-[1.7] text-fg-muted">{s.body}</p>
              <dl className="mt-7 space-y-5">
                {s.specs.map(([label, desc]) => (
                  <div key={label} className="grid grid-cols-1 gap-x-8 gap-y-1 sm:grid-cols-[12rem_minmax(0,1fr)]">
                    <dt className="text-[15px] font-medium text-fg">{label}</dt>
                    <dd className="max-w-xl text-[15px] leading-[1.65] text-fg-muted">{desc}</dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}

          <section id="code" aria-labelledby="code-heading" className="scroll-mt-24 border-b border-line py-12">
            <h2 id="code-heading" className="display-serif text-[1.75rem] sm:text-[2rem]">The loop in code</h2>
            <p className="mt-4 max-w-2xl text-[15px] leading-[1.7] text-fg-muted">
              The proof decides every retry. Both agents run on Claude: if a model fails or answers nonsense, the rule engine does its job.
            </p>
            <SqlCodeBlock title="src/server/access/check.ts" language="ts" maxHeight="max-h-[480px]" code={LOOP} className="mt-6" />
          </section>

          <div id="status" className="scroll-mt-24 pt-12">
            <LiveHealthPanel />
          </div>

          <div className="mt-12 flex flex-wrap items-center gap-3">
            <Link href="/check" className="primary-cta inline-flex min-h-11 items-center px-5 text-sm">Check a project</Link>
            <Link href="/examples" className="btn-secondary min-h-11 px-5 text-sm">See the examples</Link>
          </div>
        </div>
      </div>
    </div>
  );
}
