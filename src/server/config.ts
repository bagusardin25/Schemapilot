import path from "node:path";

function int(value: string | undefined, fallback: number, min = 0): number {
  const n = Number.parseInt(value ?? "", 10);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

function num(value: string | undefined, fallback: number): number {
  const n = Number.parseFloat(value ?? "");
  return Number.isFinite(n) ? n : fallback;
}

/**
 * An API key or token from the environment, trimmed (a pasted value often carries a trailing
 * space or newline). A value too short to be a credential (a variable created blank, or with a
 * placeholder, in the host's settings) counts as not set, so nothing is ever called with it.
 */
function secret(value: string | undefined): string | undefined {
  const v = value?.trim() ?? "";
  return v.length >= 20 ? v : undefined;
}

/** Vercel sets VERCEL=1 in its functions; a function there ends after maxDuration (300 s on Hobby). */
const onVercel = !!process.env.VERCEL;

/** "off", "false", "0", "disabled" and "none" all switch the LLMs off; anything else is "auto". */
function llmMode(value: string | undefined): "auto" | "off" {
  return ["off", "false", "0", "disabled", "none", "no"].includes((value ?? "").trim().toLowerCase()) ? "off" : "auto";
}

/**
 * Runtime configuration. Everything is overridable through environment variables so the
 * deployment (Railway/Render) can tune limits and model IDs without a code change.
 */
export const config = {
  /** Closed-loop budget: optimizer attempts before reporting a partial proof. */
  maxIterations: 3,
  /** Concurrent audits. Each peaks at ~500 MB on top of the ~100 MB idle process (measured: ~630 MB with 1, ~1 GB with 2). */
  maxConcurrentAudits: int(process.env.SP_MAX_CONCURRENT_AUDITS, 2, 1),
  maxQueuedAudits: int(process.env.SP_MAX_QUEUED_AUDITS, 12, 0),
  /** Guest mode: audits per IP per hour on the server's keys. */
  rateLimitPerHour: int(process.env.SP_RATE_LIMIT_PER_HOUR, 10, 1),
  /** Requests that bring their own key get a looser anti-abuse ceiling. */
  byokRateLimitPerHour: int(process.env.SP_BYOK_RATE_LIMIT_PER_HOUR, 60, 1),
  /** Access checks per IP per hour; past `rateLimitPerHour` they run on the rule engine alone. */
  checksPerHour: int(process.env.SP_CHECKS_PER_HOUR, 40, 1),
  maxWorkloadQueries: 8,
  maxInputBytes: 50_000,
  /** Hard ceiling for one audit, LLM calls included; the run is cancelled past it. */
  auditTimeoutMs: int(process.env.SP_AUDIT_TIMEOUT_MS, onVercel ? 270_000 : 360_000, 30_000),
  /**
   * Ceiling for one streaming POST /api/audits request, queue wait included (0 = none). On
   * Vercel it stays under the route's 300 s maxDuration so the client still receives the
   * audit_error instead of a cut connection.
   */
  streamBudgetMs: int(process.env.SP_STREAM_BUDGET_MS, onVercel ? 285_000 : 0, 0),
  /** Finished runs stay in memory (for SSE replay) this long; reports live on in the store. */
  runRetentionMs: int(process.env.SP_RUN_RETENTION_MS, 30 * 60_000, 60_000),

  gates: {
    /** Gate 3: minimum speedup of the slowest READ query... */
    minReadSpeedup: num(process.env.SP_MIN_READ_SPEEDUP, 1.5),
    /** ...or minimum reduction of buffers touched. */
    minBufferReductionPct: num(process.env.SP_MIN_BUFFER_REDUCTION_PCT, 30),
    /**
     * Gate 3: maximum increase of the per-row executor cost of the workload's writes, measured
     * by a batched replay bracketed before / after / after-rollback in the same sandbox. The
     * PRD states "+25% (or Δ ≤ 3 ms)" for statement latency; at executor level (no parse, commit,
     * WAL flush or network) relative index cost is far larger: one needed index measures +25–40%
     * on a table that already has several indexes and +50–60% on a narrow PK-only table, while
     * four overlapping indexes measure +90–100%. 75% admits one well-chosen index anywhere and
     * rejects redundant index sets. Set SP_WRITE_BUDGET_PCT to tighten or loosen it. The Δ ≤ 3 ms
     * escape applies to single-statement replays (writes that cannot be batched).
     */
    writeBudgetPct: num(process.env.SP_WRITE_BUDGET_PCT, 75),
    /** A READ query already under this latency counts as "already optimal". */
    fastQueryMs: 1,
    /** Non-target READ queries may not regress more than this. */
    readRegressionPct: 25,
  },

  sandbox: {
    /** Per-call watchdog. PGlite cannot enforce statement_timeout inside WASM, so the worker is killed instead. */
    statementTimeoutMs: int(process.env.SP_STATEMENT_TIMEOUT_MS, 15_000, 1000),
    seedTimeoutMs: int(process.env.SP_SEED_TIMEOUT_MS, 45_000, 1000),
    workerPath:
      process.env.SP_WORKER_PATH ??
      path.join(process.cwd(), "src", "server", "sandbox", "pglite-worker.mjs"),
    defaultRows: int(process.env.SP_DEFAULT_ROWS, 50_000, 1000),
  },

  storePath: process.env.SP_DB_PATH ?? path.join(process.cwd(), ".data", "schemapilot.db"),

  llm: {
    /** "auto" uses LLMs when a key is available; "off" forces the deterministic engine. */
    mode: llmMode(process.env.SP_LLM_MODE),
    googleApiKey: secret(process.env.GOOGLE_GENERATIVE_AI_API_KEY) ?? secret(process.env.GEMINI_API_KEY),
    openaiApiKey: secret(process.env.OPENAI_API_KEY),
    anthropicApiKey: secret(process.env.ANTHROPIC_API_KEY),
    deepseekApiKey: secret(process.env.DEEPSEEK_API_KEY),
    /** One fast and one reasoning model per provider. */
    models: {
      google: {
        fast: process.env.SP_MODEL_FAST_PRIMARY ?? "gemini-4-hydrogen",
        reasoning: process.env.SP_MODEL_REASONING_PRIMARY ?? "gemini-4-neon",
      },
      openai: {
        fast: process.env.SP_MODEL_FAST_FALLBACK ?? "gpt-6-luna",
        reasoning: process.env.SP_MODEL_REASONING_FALLBACK ?? "gpt-6.1-sol",
      },
      anthropic: {
        fast: process.env.SP_MODEL_FAST_ANTHROPIC ?? "claude-haiku-5-5",
        reasoning: process.env.SP_MODEL_REASONING_ANTHROPIC ?? "claude-haiku-5-5",
      },
      deepseek: {
        fast: process.env.SP_MODEL_FAST_DEEPSEEK ?? "deepseek-v4-flash",
        reasoning: process.env.SP_MODEL_REASONING_DEEPSEEK ?? "deepseek-v4-pro",
      },
    },
    /**
     * Which provider answers first for each agent, e.g. "profiler=google,seeder=anthropic".
     * Unlisted agents keep the default in src/server/llm/providers.ts; the other configured
     * providers back the lead up in ring order.
     */
    routing: process.env.SP_LLM_ROUTING ?? "",
    /** Total budget of one model call, its retry included. A provider that times out is skipped for the rest of that audit. */
    timeoutMs: int(process.env.SP_LLM_TIMEOUT_MS, 30_000, 1000),
  },

  githubToken: secret(process.env.GITHUB_TOKEN),
  /** PR imports per IP per hour (each costs 2–5 GitHub REST calls; unauthenticated GitHub allows 60/h per server). */
  prImportRateLimitPerHour: int(process.env.SP_PR_IMPORT_RATE_LIMIT_PER_HOUR, 30, 1),

  http: {
    /** Proxies in front of the app that append to X-Forwarded-For (Railway/Render edge = 1). */
    trustedProxyHops: int(process.env.SP_TRUSTED_PROXY_HOPS, 1, 0),
    /** A header the platform overwrites with the client address (e.g. "x-real-ip"); wins over X-Forwarded-For. */
    clientIpHeader: process.env.SP_CLIENT_IP_HEADER?.trim().toLowerCase() || undefined,
  },
} as const;

export type AppConfig = typeof config;
