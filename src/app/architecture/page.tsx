import type { Metadata } from "next";
import Link from "next/link";
import {
  ArrowUpRight,
  CheckCircle2,
  Cpu,
  Database,
  Fingerprint,
  Gauge,
  Layers,
  Lock,
  Radio,
  ShieldCheck,
  Terminal,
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
    title: "Multi-Agent Closed-Loop Topology",
    subtitle: "5 Specialized Agents Coordinated by a Deterministic State Machine",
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
    title: "Isolated Ephemeral PGlite Sandbox",
    subtitle: "Real PostgreSQL Compiled to WASM, One Instance Per Audit",
    icon: Database,
    body: "Every audit boots a fresh in-memory @electric-sql/pglite (0.6.1) instance inside a Node.js worker thread. PGlite cannot enforce statement_timeout inside WASM, so every call runs under a watchdog (15 s by default, SP_STATEMENT_TIMEOUT_MS) that terminates the worker on overrun. Seeding ends with VACUUM ANALYZE on every table, and the sandbox is closed in a finally block whatever the outcome.",
    specs: [
      { label: "Zero Cross-Audit Contamination", desc: "No two audits ever share an instance. By default 2 run at once (SP_MAX_CONCURRENT_AUDITS); the rest wait in a bounded queue of 12 and see their position live." },
      { label: "Sub-Second Scale Seeding", desc: `generate_series() keeps seeding fast: ${SEEDING}, so the planner picks the plans a production table would get.` },
      { label: "Zero External DB Risk", desc: "No TCP/SSH credentials and no connection to your database: the schema, migration and workload you paste are all it sees." },
    ],
  },
  {
    num: "03",
    id: "gates",
    navTitle: "Proof gates",
    title: "Three Deterministic Non-LLM Proof Gates",
    subtitle: "Hard Verification That Rejects Bad Drafts & Forces Self-Correction",
    icon: ShieldCheck,
    body: "If any gate returns REJECTED, the orchestrator sends exact PostgreSQL errors, lock violations, SHA-256 diffs, or write regression numbers back to OptimizerAgent (bounded to max 3 iterations).",
    specs: [
      { label: "Gate 1 · Lock & Rollback", desc: "libpg-query AST lock rules over expand, contract and rollback, then a live expand -> contract run with table-rewrite detection, intent coverage against the migration as written, and a replayed rollback that must restore the seeded data." },
      { label: "Gate 2 · SHA-256 Equivalence", desc: "SHA-256 over canonically sorted READ result sets, migration as written vs patch; WRITE receipts (success + affected rows) must match too. Any drift rejects the patch." },
      { label: "Gate 3 · Read/Write Tradeoff", desc: "Median of 3 EXPLAIN (ANALYZE, BUFFERS) per READ: the target must be >=1.5x faster or touch >=30% fewer buffers, no other read may slow >25%. Writes replay as 500-row batches; per-row executor cost may rise at most +75% (SP_WRITE_BUDGET_PCT)." },
    ],
  },
  {
    num: "04",
    id: "resilience",
    navTitle: "Failover & BYOK",
    title: "Vercel AI SDK 7.1 & Resilient Failover",
    subtitle: "Strict Structured Outputs, Automatic Provider Failover & BYOK",
    icon: Lock,
    body: "Built on Vercel AI SDK 7.1 using the modern generateText({ output: Output.object({ schema }) }) API (replacing deprecated generateObject) with Zod 4.6 validation and multi-provider fallback.",
    specs: [
      { label: "Primary Model Tier", desc: "Gemini 4 Hydrogen (fast profiling/seeding) + Gemini 4 Neon (deep SQL optimization); every model ID is overridable via SP_MODEL_*." },
      { label: "Automatic Failover", desc: "On any provider error (429, 503, timeout, or an object that fails the Zod schema) the call moves to OpenAI GPT-6 Luna / GPT-6.1 Sol, and the trace records why." },
      { label: "Deterministic Last Resort", desc: "With no API key, or when every model fails, each agent falls back to the deterministic engine, so the sandbox, the gates and the proof still run." },
      { label: "Guest Rate Limit + BYOK", desc: "10 audits/IP/hour for guests, 60 with a key sent per audit in the x-byok-key header, which is never logged or stored." },
    ],
  },
  {
    num: "05",
    id: "telemetry",
    navTitle: "SSE telemetry",
    title: "Real-Time SSE Telemetry & Zero-Timeout Hosting",
    subtitle: "Transparent Live Execution Trace Deployed on Long-Lived Node.js",
    icon: Radio,
    body: "Every stage transition, PGlite tool execution, gate verdict, and retry diagnostic streams to the UI via Server-Sent Events (GET /api/audits/[id]/stream). The app is built for a long-lived Node.js host (Railway/Render), so an audit (capped at 6 minutes by default, SP_AUDIT_TIMEOUT_MS) is never cut off by a serverless timeout.",
    specs: [
      { label: "Resumable Streams", desc: "Each event carries a sequence id: a reconnect with Last-Event-ID replays only what was missed, and a finished audit answers 204 so EventSource stops retrying." },
      { label: "Shareable Permalinks", desc: "Completed audits persist in SQLite (SP_DB_PATH) so every verification receipt gets a /reports/[id] URL that survives restarts." },
      { label: "GitHub Public PR Diffs", desc: "Server-side PR fetcher extracts .sql / Prisma / Drizzle migration files and rebuilds the base schema from a snapshot or from the earlier migrations." },
    ],
  },
  {
    num: "06",
    id: "motion",
    navTitle: "3D UI & theming",
    title: "60fps Cosmic 3D UI Architecture",
    subtitle: "Superteam-Inspired Depth With Zero Heavy WebGL Canvas Overhead",
    icon: Layers,
    body: "Inspired by superteam.fun, SchemaPilot delivers tactile 3D spatial depth using CSS perspective/preserve-3d isometric stacks, spring pointer-tilt cards (Motion 14.14), GSAP 3.15 threat-trace timelines, and pure-CSS GPU-composited starfields, entrance reveals & marquees.",
    specs: [
      { label: "0 WebGL Runtime Bloat", desc: "No heavy Three.js scene loop draining battery or dropping frames on laptop integrated GPUs." },
      { label: "Reduced-Motion Compliant", desc: "Respects prefers-reduced-motion and animates strictly transform/opacity/background-position." },
      { label: "Night & Daylight Themes", desc: "One set of CSS-variable design tokens drives both themes; the choice is saved and applied before first paint." },
    ],
  },
];

const READINESS_MATRIX = [
  { label: "Full-Stack Runtime", val: "Next.js 16.5 + React 19.3", ok: "Unified TS Monolith" },
  { label: "Sandbox Engine", val: "@electric-sql/pglite 0.6", ok: "Isolated In-Memory PG" },
  { label: "Structured AI SDK", val: "AI SDK 7.1 + Zod 4.6", ok: "Output.object() + Failover" },
  { label: "3D Motion Budget", val: "GSAP 3.15 + Motion 14.14", ok: "0 WebGL · 60fps CSS 3D" },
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

// src/server/llm/providers.ts (abridged): Gemini first, then OpenAI, until one validates.
for (const ref of ctx.chains[req.tier]) {
  try {
    const res = await generateText({
      model: ref.model,
      instructions: req.instructions,
      prompt: req.prompt, // measured baseline + GateFailureDiagnostic on retries
      output: Output.object({ schema: req.schema, name: req.name }),
      timeout: config.llm.timeoutMs,
      abortSignal: ctx.signal,
    });
    return { output: res.output, model: ref.modelId, fallback: errors.length > 0, errors };
  } catch (e) {
    errors.push(\`\${ref.modelId}: \${describeError(e)}\`); // reported in the SSE trace
  }
}
throw new LlmUnavailableError(errors); // -> the deterministic engine takes over`;

export default function ArchitecturePage() {
  return (
    <div className="relative py-14 sm:py-20">
      <div className="mx-auto max-w-6xl px-4 sm:px-6 lg:px-8">
        {/* Header */}
        <div className="max-w-3xl">
          <span className="tinted tone-amber tone-text inline-flex items-center gap-2 rounded-full px-3.5 py-1 font-mono-code text-xs font-bold uppercase tracking-wider">
            <Gauge className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            35% Technical Architecture Deep-Dive
          </span>
          <h1 className="metallic-heading mt-4 text-[34px] font-bold leading-tight sm:text-[50px]">
            Engineering &amp; Proof Architecture
          </h1>
          <p className="mt-4 text-base leading-relaxed text-fg-muted">
            A transparent breakdown of how <strong className="text-fg">SchemaPilot</strong>{" "}
            combines 5 specialized agents, an isolated ephemeral PostgreSQL engine, and 3
            non-LLM verification gates inside a unified Next.js 16.5 full-stack monolith.
          </p>
        </div>

        {/* Live System Readiness Matrix */}
        <dl className="mt-10 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {READINESS_MATRIX.map((item) => (
            <div key={item.label} className="panel min-w-0 p-4">
              <dt className="font-mono-code text-[11px] font-semibold uppercase tracking-wider text-fg-subtle">
                {item.label}
              </dt>
              <dd className="mt-1.5 font-display text-sm font-bold text-fg">{item.val}</dd>
              <dd className="mt-2 inline-flex items-center gap-1.5 font-mono-code text-[11px] text-ok">
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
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
                  className="panel scroll-mt-24 rounded-3xl p-6 sm:p-8"
                >
                  <div className="flex items-start justify-between gap-4 border-b border-line pb-5">
                    <div className="flex min-w-0 items-start gap-4">
                      <span
                        aria-hidden="true"
                        className="font-display text-3xl font-extrabold leading-none text-amber sm:text-4xl"
                      >
                        {sec.num}
                      </span>
                      <div className="min-w-0">
                        <h2
                          id={`${sec.id}-heading`}
                          className="font-display text-xl font-bold text-fg sm:text-2xl"
                        >
                          {sec.title}
                        </h2>
                        <p className="mt-1 text-xs font-semibold text-violet">{sec.subtitle}</p>
                      </div>
                    </div>
                    <div className="hidden h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-line-strong bg-fg/[0.04] text-amber-tint sm:flex">
                      <Icon className="h-5 w-5" aria-hidden="true" />
                    </div>
                  </div>

                  <p className="mt-5 text-sm leading-relaxed text-fg-muted sm:text-[15px]">
                    {sec.body}
                  </p>

                  <dl className="mt-6 grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
                    {sec.specs.map((spec) => (
                      <div
                        key={spec.label}
                        className="min-w-0 rounded-xl border border-line bg-sunken p-4"
                      >
                        <dt className="flex items-center gap-2 font-mono-code text-xs font-bold text-fg">
                          <Fingerprint
                            className="h-3.5 w-3.5 shrink-0 text-violet"
                            aria-hidden="true"
                          />
                          <span>{spec.label}</span>
                        </dt>
                        <dd className="mt-2 text-xs leading-relaxed text-fg-muted">{spec.desc}</dd>
                      </div>
                    ))}
                  </dl>
                </section>
              );
            })}

            {/* Modern AI SDK 7.1 Structured Output Code Contract */}
            <section aria-labelledby="contract-heading">
              <h2 id="contract-heading" className="mb-3 font-display text-lg font-bold text-fg">
                Structured Agent Output Contract (AI SDK 7.1 + Zod 4.6)
              </h2>
              <SqlCodeBlock
                title="src/server/agents/optimizer.ts · src/server/llm/providers.ts"
                badge="AI SDK 7.1 · NO DEPRECATED generateObject()"
                badgeTone="purple"
                language="ts"
                maxHeight="max-h-[460px]"
                code={ZOD_CONTRACT_SAMPLE}
              />
            </section>

            {/* Bottom CTA */}
            <div className="panel flex flex-wrap items-center justify-between gap-4 p-6">
              <div className="min-w-0">
                <h2 className="font-display text-lg font-bold text-fg">
                  Ready to watch all 3 deterministic gates execute live?
                </h2>
                <p className="mt-1 text-xs leading-relaxed text-fg-muted">
                  Test the Flash Sale Lock Disaster with 1 click — zero login required.
                </p>
              </div>
              <Link
                href="/playground?preset=flash-sale-lock&autorun=1"
                className="primary-cta inline-flex min-h-11 items-center gap-2 px-5 py-3 text-xs"
              >
                <Terminal className="h-4 w-4" aria-hidden="true" />
                <span>Launch Live Sandbox</span>
                <ArrowUpRight className="h-4 w-4" aria-hidden="true" />
              </Link>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
