import path from "node:path";

function int(value: string | undefined, fallback: number, min = 0): number {
  const n = Number.parseInt(value ?? "", 10);
  return Number.isFinite(n) && n >= min ? n : fallback;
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

/** "off", "false", "0", "disabled" and "none" all switch the models off; anything else is "auto". */
function llmMode(value: string | undefined): "auto" | "off" {
  return ["off", "false", "0", "disabled", "none", "no"].includes((value ?? "").trim().toLowerCase()) ? "off" : "auto";
}

/** Everything a deployment can tune through environment variables. `.env.example` explains them. */
export const config = {
  /** Checks that run at the same time. Each holds a whole PostgreSQL in memory. */
  maxConcurrentChecks: int(process.env.SP_MAX_CONCURRENT_CHECKS, 2, 1),
  maxQueuedChecks: int(process.env.SP_MAX_QUEUED_CHECKS, 12, 0),
  /** Checks per IP per hour; past `aiChecksPerHour` they run on the rule engine alone. */
  checksPerHour: int(process.env.SP_CHECKS_PER_HOUR, 40, 1),
  aiChecksPerHour: int(process.env.SP_AI_CHECKS_PER_HOUR, 10, 1),
  /** Hard ceiling for one check, model calls included. On Vercel it ends before the function does. */
  checkTimeoutMs: int(process.env.SP_CHECK_TIMEOUT_MS, onVercel ? 270_000 : 360_000, 30_000),

  sandbox: {
    /** Per-call watchdog. PGlite cannot enforce statement_timeout inside WASM, so the worker is killed instead. */
    statementTimeoutMs: int(process.env.SP_STATEMENT_TIMEOUT_MS, 15_000, 1000),
    workerPath: process.env.SP_WORKER_PATH ?? path.join(process.cwd(), "src", "server", "sandbox", "pglite-worker.mjs"),
  },

  llm: {
    /** "auto" uses a model when a key is available; "off" forces the rule engine. */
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
     * Providers that may be used, e.g. "anthropic,openai". A key for any other provider is
     * ignored. Empty = Anthropic alone.
     */
    providers: process.env.SP_LLM_PROVIDERS ?? "",
    /**
     * Which provider answers first for each agent, e.g. "cartographer=anthropic,repairer=openai".
     * Unlisted agents keep the default in src/server/llm/providers.ts; the other configured
     * providers back the lead up in ring order.
     */
    routing: process.env.SP_LLM_ROUTING ?? "",
    /** Total budget of one model call, its retry included. A provider that times out is skipped for the rest of that check. */
    timeoutMs: int(process.env.SP_LLM_TIMEOUT_MS, 30_000, 1000),
  },

  githubToken: secret(process.env.GITHUB_TOKEN),

  http: {
    /** Proxies in front of the app that append to X-Forwarded-For (Railway/Render edge = 1). */
    trustedProxyHops: int(process.env.SP_TRUSTED_PROXY_HOPS, 1, 0),
    /** A header the platform overwrites with the client address (e.g. "x-real-ip"); wins over X-Forwarded-For. */
    clientIpHeader: process.env.SP_CLIENT_IP_HEADER?.trim().toLowerCase() || undefined,
  },
} as const;
