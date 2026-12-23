import type { Metadata } from "next";
import Link from "next/link";
import {
  ArrowUpRight,
  CheckCircle2,
  Cpu,
  Database,
  Layers,
  Lock,
  Radio,
  ShieldCheck,
} from "lucide-react";
import { SqlCodeBlock } from "@/components/ui/SqlCodeBlock";
import { SectionNav } from "@/components/architecture/SectionNav";
import { LiveHealthPanel } from "@/components/architecture/LiveHealthPanel";
import { PRESET_SCENARIOS } from "@/lib/presets";

export const metadata: Metadata = {
  title: "System Architecture",
  description:
    "Deep-dive into SchemaPilot's 5-agent closed-loop orchestrator, ephemeral PGlite sandbox, 3 deterministic verification gates, and resilient fallback architecture.",
};

/** Seeding volume and time of the recorded preset runs, read from their trace ("Seeded 55,000 rows across 2 tables in 482 ms …"). */
const SEEDING = (() => {
  const runs = PRESET_SCENARIOS.flatMap((p) => {
    for (const t of p.report.traceLogs) {
      const m = t.message.match(/^Seeded ([\d,]+) rows across \d+ tables? in (\d+) ms/);
      if (m) return [{ rows: Number(m[1].replace(/,/g, "")), ms: Number(m[2]) }];
    }
    return [];
  });
  const fmt = (n: number) => n.toLocaleString("en-US");
  const span = (values: number[], unit = "") =>
    Math.min(...values) === Math.max(...values) ? `${fmt(values[0])}${unit}` : `${fmt(Math.min(...values))}–${fmt(Math.max(...values))}${unit}`;
  return runs.length
    ? `the recorded preset runs seed ${span(runs.map((r) => r.rows))} rows in ${span(runs.map((r) => r.ms), " ms")}`
    : "seeding finishes in well under a second for the presets";
})();

const ARCHITECTURE_SECTIONS = [
  {
    num: "01",
    id: "topology",
    navTitle: "Agent topology",
    title: "Multi-agent closed-loop topology",
    subtitle: "Five specialised agents coordinated by a deterministic state machine",
    icon: Cpu,
    body: "Instead of a monolithic prompt wrapper, SchemaPilot divides PostgreSQL auditing into 5 bounded roles communicating over strict Zod v4 contracts. No agent is allowed to declare its own fix valid — control always passes to non-LLM proof gates.",
    specs: [
      { label: "ProfilerAgent", desc: "Extracts table schemas, foreign keys, READ vs WRITE queries, and filter predicates." },
      { label: "SeederAgent", desc: "Plans generate_series() seeding: 50k rows in the largest table by default (SP_DEFAULT_ROWS, capped at 60k), smaller tables scaled down, foreign keys skewed toward hot parents, realistic NULL fractions." },
      { label: "LockAuditorAgent", desc: "Enriches AST lock classification with production blast-radius impact analysis." },
      { label: "OptimizerAgent", desc: "Authors Expand-Contract DDL, Rollback SQL, partial/covering indexes, and sargable rewrites." },
      { label: "SynthesisAgent", desc: "Injects verified Postgres metrics into a ready-to-merge GitHub PR review comment." },
    ],
  },
  {
    num: "02",
    id: "sandbox",
    navTitle: "PGlite sandbox",
    title: "Isolated, ephemeral PGlite sandbox",
    subtitle: "Real PostgreSQL compiled to WASM, one instance per audit",
    icon: Database,
    body: "Every audit boots a fresh in-memory @electric-sql/pglite (0.6.1) instance inside a Node.js worker thread. PGlite cannot enforce statement_timeout inside WASM, so every call runs under a watchdog (15 s by default, SP_STATEMENT_TIMEOUT_MS) that terminates the worker on overrun. Seeding ends with VACUUM ANALYZE on every table, and the sandbox is closed in a finally block whatever the outcome.",
    specs: [
      { label: "No cross-audit contamination", desc: "No two audits ever share an instance. By default 2 run at once (SP_MAX_CONCURRENT_AUDITS); the rest wait in a bounded queue of 12 and see their position live." },
      { label: "Sub-second seeding at scale", desc: `generate_series() keeps seeding fast: ${SEEDING}, so the planner picks the plans a production table would get.` },
      { label: "No external database risk", desc: "No TCP/SSH credentials and no connection to your database: the schema, migration and workload you paste are all it sees." },
    ],
  },
  {
    num: "03",
    id: "gates",
    navTitle: "Proof gates",
    title: "Three deterministic proof gates",
    subtitle: "Verification without an LLM: bad drafts are rejected and sent back for correction",
    icon: ShieldCheck,
    body: "If any gate returns REJECTED, the orchestrator sends exact PostgreSQL errors, lock violations, SHA-256 diffs, or write regression numbers back to OptimizerAgent (bounded to max 3 iterations).",
    specs: [
      { label: "Gate 1 · Lock and rollback", desc: "libpg-query AST lock rules over expand, contract and rollback, then a live expand → contract run with table-rewrite detection, intent coverage against the migration as written, and a replayed rollback that must restore the seeded data." },
      { label: "Gate 2 · SHA-256 equivalence", desc: "SHA-256 over canonically sorted READ result sets, migration as written vs patch; WRITE receipts (success + affected rows) must match too. Any drift rejects the patch." },
      { label: "Gate 3 · Read/write tradeoff", desc: "Median of 3 EXPLAIN (ANALYZE, BUFFERS) per READ: the target must be ≥ 1.5× faster or touch ≥ 30% fewer buffers, and no other read may slow by more than 25%. Writes replay as 500-row batches; per-row executor cost may rise at most +75% (SP_WRITE_BUDGET_PCT)." },
    ],
  },
  {
    num: "04",
    id: "resilience",
    navTitle: "Failover and keys",
    title: "Providers that back each other up",
    subtitle: "Gemini, OpenAI and Anthropic share the agents on Vercel AI SDK 7.1; any of them can cover for the others",
    icon: Lock,
    body: "Built on Vercel AI SDK 7.1 using the modern generateText({ output: Output.object({ schema }) }) API (replacing deprecated generateObject) with Zod 4.6 validation. Each agent has a lead provider, the others stand behind it, and the deterministic engine answers last.",
    specs: [
      { label: "A lead per agent", desc: "By default Gemini leads the Profiler, OpenAI leads the LockAuditor and the Optimizer, and Anthropic leads the Seeder and the Synthesizer. DeepSeek can join as a fourth. SP_LLM_ROUTING changes the leads, SP_MODEL_* the model IDs." },
      { label: "Backup on any failure", desc: "On a provider error (401, 429, 503, timeout), an object that fails the Zod schema, or an answer the agent's own check rejects, the call moves to the next provider, and the trace records why. What fails hard is skipped for the rest of that audit: the whole provider for a rejected key or an empty balance, only that model for a quota, an unknown model or a timeout. The server remembers it for a few minutes, so the next audit does not pay for the same failed call." },
      { label: "A different model after a rejection", desc: "When a gate rejects a patch, the next Optimizer iteration is led by the next provider in the ring, so the retry is not the same model repeating itself." },
      { label: "Deterministic last resort", desc: "With no API key, or when every provider fails, each agent falls back to the deterministic engine, so the sandbox, the gates and the proof still run." },
      { label: "Guest rate limit and own key", desc: "10 audits/IP/hour for guests, 60 with a Gemini, OpenAI, Anthropic or DeepSeek key sent per audit in the x-byok-key header, which is never logged or stored." },
    ],
  },
  {
    num: "05",
    id: "telemetry",
    navTitle: "SSE telemetry",
    title: "Real-time SSE telemetry in a single request",
    subtitle: "A live execution trace on a long-lived server or a serverless function",
    icon: Radio,
    body: "Every stage transition, PGlite tool execution, gate verdict, and retry diagnostic streams to the UI as Server-Sent Events in the response to POST /api/audits itself. The audit and its stream share one request, so it runs on a long-lived Node.js host or inside one Vercel function (maxDuration 300 s; audits are capped at 270 s there and at 6 minutes elsewhere, SP_AUDIT_TIMEOUT_MS). Closing the request cancels the audit.",
    specs: [
      { label: "One-request streams", desc: "Each event carries a sequence id, and the final audit_completed event carries the full report. API clients on a single server can still take the 202 form and follow GET /api/audits/[id]/stream, which resumes with Last-Event-ID." },
      { label: "Shareable permalinks", desc: "On a long-lived host, completed audits persist in SQLite (SP_DB_PATH) and /reports/[id] survives restarts. On serverless hosts the browser that ran the audit keeps its last 10 reports, and /reports/[id] falls back to that copy." },
      { label: "Public GitHub PR diffs", desc: "Server-side PR fetcher extracts .sql / Prisma / Drizzle migration files and rebuilds the base schema from a snapshot or from the earlier migrations." },
    ],
  },
  {
    num: "06",
    id: "motion",
    navTitle: "Design system",
    title: "Ink & Paper design system",
    subtitle: "CSS-variable tokens, editorial type and restrained motion",
    icon: Layers,
    body: "SchemaPilot's interface runs on one set of CSS-variable tokens: warm neutral surfaces, a single Postgres-blue accent, and colour reserved for proof verdicts. Newsreader sets the headings, Geist the interface and Geist Mono the SQL and measurements; motion is limited to short GSAP and Motion reveals and the replay of a recorded audit.",
    specs: [
      { label: "No heavy asset downloads", desc: "No images, video or WebGL on the landing page: it is text, hairline rules and measurements read from the recorded runs, including the audit replayed in the hero." },
      { label: "Reduced-motion compliant", desc: "Honors prefers-reduced-motion by dropping entrance animations and transforms, with accessible keyboard navigation across every control." },
      { label: "Dark and light themes", desc: "One set of CSS-variable tokens drives both themes with zero flash before first paint." },
    ],
  },
];

const READINESS_MATRIX = [
  { label: "Full-stack runtime", val: "Next.js 16.5 + React 19.3", ok: "One TypeScript monolith" },
  { label: "Sandbox engine", val: "@electric-sql/pglite 0.6", ok: "Isolated, in-memory Postgres" },
  { label: "Structured output", val: "AI SDK 7.1 + Zod 4.6", ok: "Output.object() with failover" },
  { label: "Interface and motion", val: "Tailwind CSS 4 + GSAP 3.15 + Motion", ok: "Light and dark, reduced-motion safe" },
];

const ZOD_CONTRACT_SAMPLE = `// src/server/agents/optimizer.ts (abridged): the model decides indexes and
// rewrites; a deterministic assembler writes the expand / contract / rollback SQL,
// so the patch is lock-safe by construction before the gates even run.
const DecisionSchema = z.object({
  strategy: z.string(),
  rationale: z.string().describe("Read-vs-write tradeoff, citing only measured numbers."),
  keepIndexes: z.array(z.string()),
  addCandidates: z.array(z.string()).describe("Measured advisor candidates to add."),
  customIndexes: z.array(z.object({
    table: z.string(),
    columns: z.array(z.string()),
    include: z.array(z.string()),
    where: z.string().nullable(), // partial-index predicate
    reason: z.string(),
  })),
  dropReasons: z.array(z.object({ name: z.string(), reason: z.string() })),
  queryRewrites: z.array(z.object({ queryId: z.string(), sql: z.string(), note: z.string() })),
});

// src/server/llm/providers.ts (abridged): the agent's lead first, then the other providers.
// The Optimizer passes rotation = iteration - 1, so a rejected patch is retried by another model.
for (const ref of modelChain(ctx, req.tier, req.role, req.rotation)) {
  try {
    const res = await generateText({
      model: ref.model,
      instructions: req.instructions,
      prompt: req.prompt, // measured baseline + GateFailureDiagnostic on retries
      output: Output.object({ schema: req.schema, name: req.name }),
      timeout: config.llm.timeoutMs,
      abortSignal: ctx.signal,
    });
    const accepted = req.accept ? await req.accept(res.output) : res.output;
    if (typeof accepted === "string") {
      errors.push(\`\${ref.modelId}: answer rejected (\${accepted})\`); // next provider's turn
      continue;
    }
    return { output: accepted, model: ref.modelId, fallback: errors.length > 0, errors };
  } catch (e) {
    errors.push(\`\${ref.modelId}: \${describeError(e)}\`); // reported in the SSE trace
    const outage = outageOf(e); // bad key -> the provider; quota, unknown model, timeout -> that model
    if (outage) ctx.down.set(outage.scope === "provider" ? ref.provider : modelKey(ref), describeError(e));
  }
}
throw new LlmUnavailableError(errors); // -> the deterministic engine takes over`;

export default function ArchitecturePage() {
  return (
    <div className="relative py-14 sm:py-20">
      <div className="mx-auto max-w-6xl px-4 sm:px-6 lg:px-8">
        {/* Header */}
        <div className="max-w-3xl">
          <p className="eyebrow text-fg-subtle">Architecture</p>
          <h1 className="metallic-heading mt-5 text-[38px] sm:text-[54px]">
            How the proof is built
          </h1>
          <p className="mt-4 text-base leading-relaxed text-fg-muted">
            SchemaPilot combines five specialised agents, an isolated and ephemeral PostgreSQL
            engine, and three verification gates that never ask an LLM, all inside one Next.js
            16.5 application.
          </p>
        </div>

        {/* Live System Readiness Matrix */}
        <dl className="mt-10 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {READINESS_MATRIX.map((item) => (
            <div key={item.label} className="min-w-0 rounded-lg border border-line bg-surface p-4">
              <dt className="text-xs text-fg-subtle">
                {item.label}
              </dt>
              <dd className="mt-1.5 text-sm font-medium text-fg">{item.val}</dd>
              <dd className="mt-2 inline-flex items-start gap-1.5 text-xs leading-snug text-fg-muted">
                <CheckCircle2 className="mt-px h-3.5 w-3.5 shrink-0 text-ok" aria-hidden="true" />
                <span>{item.ok}</span>
              </dd>
            </div>
          ))}
        </dl>

        <LiveHealthPanel />

        {/* Section rail + 6 numbered sections */}
        <div className="mt-12 grid grid-cols-1 gap-8 lg:grid-cols-[200px_minmax(0,1fr)] lg:gap-10">
          <SectionNav
            items={ARCHITECTURE_SECTIONS.map((sec) => ({
              id: sec.id,
              num: sec.num,
              title: sec.navTitle,
            }))}
          />

          <div className="min-w-0 space-y-8">
            {ARCHITECTURE_SECTIONS.map((sec) => {
              const Icon = sec.icon;
              return (
                <section
                  key={sec.num}
                  id={sec.id}
                  aria-labelledby={`${sec.id}-heading`}
                  className="card scroll-mt-24 p-6 sm:p-8"
                >
                  <div className="flex items-start justify-between gap-4 border-b border-line pb-5">
                    <div className="flex min-w-0 items-start gap-4">
                      <span
                        aria-hidden="true"
                        className="pt-1.5 font-mono-code text-xs leading-none text-fg-subtle"
                      >
                        {sec.num}
                      </span>
                      <div className="min-w-0">
                        <h2
                          id={`${sec.id}-heading`}
                          className="display-serif text-[1.5rem] leading-tight sm:text-[1.75rem]"
                        >
                          {sec.title}
                        </h2>
                        <p className="mt-1.5 text-[13px] leading-relaxed text-fg-muted">{sec.subtitle}</p>
                      </div>
                    </div>
                    <div className="hidden h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-line bg-surface-2 text-fg-muted sm:flex">
                      <Icon className="h-4 w-4" aria-hidden="true" />
                    </div>
                  </div>

                  <p className="mt-5 text-sm leading-relaxed text-fg-muted sm:text-[15px]">
                    {sec.body}
                  </p>

                  <dl className="mt-6 grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
                    {sec.specs.map((spec) => (
                      <div
                        key={spec.label}
                        className="min-w-0 rounded-lg border border-line bg-sunken p-4"
                      >
                        <dt
                          className={
                            sec.id === "topology"
                              ? "font-mono-code text-[13px] font-medium text-fg"
                              : "text-[13px] font-medium text-fg"
                          }
                        >
                          {spec.label}
                        </dt>
                        <dd className="mt-1.5 text-[13px] leading-relaxed text-fg-muted">{spec.desc}</dd>
                      </div>
                    ))}
                  </dl>
                </section>
              );
            })}

            {/* Modern AI SDK 7.1 Structured Output Code Contract */}
            <section aria-labelledby="contract-heading">
              <h2 id="contract-heading" className="mb-3 text-base font-medium text-fg">
                Structured agent output contract
              </h2>
              <SqlCodeBlock
                title="src/server/agents/optimizer.ts · src/server/llm/providers.ts"
                badge="AI SDK 7.1 + Zod 4.6"
                language="ts"
                maxHeight="max-h-[460px]"
                code={ZOD_CONTRACT_SAMPLE}
              />
            </section>

            {/* Bottom CTA */}
            <div className="card flex flex-wrap items-center justify-between gap-4 p-6">
              <div className="min-w-0">
                <h2 className="text-base font-medium text-fg">
                  Watch all three gates run on a real migration.
                </h2>
                <p className="mt-1 text-[13px] leading-relaxed text-fg-muted">
                  Runs the flash-sale lock disaster in one click. No login required.
                </p>
              </div>
              <Link
                href="/playground?preset=flash-sale-lock&autorun=1"
                className="primary-cta inline-flex min-h-11 items-center gap-2 px-5 py-2.5 text-sm"
              >
                <span>Launch live sandbox</span>
                <ArrowUpRight className="h-4 w-4" aria-hidden="true" />
              </Link>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
