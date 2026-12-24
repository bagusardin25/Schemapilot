import { generateText, Output, type LanguageModel } from "ai";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createDeepSeek } from "@ai-sdk/deepseek";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import type { z } from "zod";
import { config } from "../config";

/**
 * LLM access for the agents. Up to four providers (Gemini, OpenAI, Anthropic, DeepSeek) share one audit:
 *
 * - Role routing: every agent has a lead provider, so a normal audit already uses several.
 * - Backup: when the lead errors, times out or returns an answer the agent's own checks reject,
 *   the next provider in the ring answers instead; the deterministic engine is the last resort.
 * - Rotation: when a gate rejects the optimizer's patch, the next iteration is led by the next
 *   provider, so a different model gets the retry together with the gate's diagnostic.
 * - Circuit breaker: what fails hard is skipped for the rest of that audit, so it costs one
 *   failed call, not one per agent. A bad key, an empty balance or an unreachable host takes the whole
 *   provider out; a quota, an unknown model or a timeout takes out that one model, and the provider's
 *   fast model may still answer a reasoning call as the last resort. With the server's own keys
 *   the breaker is remembered for a few minutes, so the next audits skip the dead model too.
 *
 * A request that brings its own key uses only that provider. Keys never leave this module: they
 * are not logged, not stored, and redacted from every error message that could reach the trace.
 */

export type Tier = "fast" | "reasoning";
export type ProviderName = "google" | "openai" | "anthropic" | "deepseek";
export type AgentRole = "profiler" | "seeder" | "lock_auditor" | "optimizer" | "synthesizer" | "cartographer" | "repairer";

/** The order providers hand work to each other in. */
export const PROVIDER_RING: readonly ProviderName[] = ["google", "openai", "anthropic", "deepseek"];

export const PROVIDER_LABELS: Record<ProviderName, string> = { google: "Google Gemini", openai: "OpenAI", anthropic: "Anthropic", deepseek: "DeepSeek" };

/**
 * Lead provider per agent unless SP_LLM_ROUTING says otherwise. The four fast calls are spread
 * over Gemini, OpenAI and Anthropic; the Optimizer, the one reasoning call, leads with OpenAI
 * because free-tier Gemini keys carry no quota for Gemini's reasoning model. DeepSeek leads no
 * agent: with a key it only backs the others up.
 */
const DEFAULT_ROUTING: Record<AgentRole, ProviderName> = {
  profiler: "google",
  seeder: "anthropic",
  lock_auditor: "openai",
  optimizer: "openai",
  synthesizer: "anthropic",
  cartographer: "anthropic",
  repairer: "openai",
};

const PROVIDER_ALIASES: Record<string, ProviderName> = { google: "google", gemini: "google", openai: "openai", gpt: "openai", anthropic: "anthropic", claude: "anthropic", deepseek: "deepseek" };

/** Parses "profiler=google,seeder=anthropic"; unknown agents or providers are ignored. */
export function parseRouting(spec: string): Record<AgentRole, ProviderName> {
  const routing = { ...DEFAULT_ROUTING };
  for (const pair of spec.split(/[,;\s]+/)) {
    const [role, provider] = pair.split("=").map((s) => s?.trim().toLowerCase());
    if (role && provider && role in routing && provider in PROVIDER_ALIASES) routing[role as AgentRole] = PROVIDER_ALIASES[provider];
  }
  return routing;
}

export interface ModelRef {
  provider: ProviderName;
  modelId: string;
  model: LanguageModel;
}

export interface ProviderModels {
  name: ProviderName;
  fast: ModelRef;
  reasoning: ModelRef;
}

export interface LlmContext {
  enabled: boolean;
  /** The request brought its own key (only that provider is used). */
  byok: ProviderName | null;
  /** Configured providers, in ring order. */
  providers: ProviderModels[];
  routing: Record<AgentRole, ProviderName>;
  /**
   * What failed hard, with the reason: a provider ("google") or one of its models
   * ("google:gemini-4-neon"). Skipped until the audit ends.
   */
  down: Map<string, string>;
  signal?: AbortSignal;
  /** Called if a visitor's BYOK key is rejected with an auth error (401/403). */
  onByokAuthFailed?: () => void;
}

export interface StructuredResult<T> {
  output: T;
  model: string;
  provider: ProviderName;
  /** Tokens of every attempt, rejected answers included. */
  tokens: number;
  latencyMs: number;
  /** A model earlier in the chain failed and a later one answered. */
  fallback: boolean;
  /** Sanitized errors of the models that failed before this one answered. */
  errors: string[];
  /** Set when the agent's lead model was not tried because it is known to be down, with why. */
  leadSkipped?: string;
}

export class LlmUnavailableError extends Error {
  constructor(
    readonly errors: string[],
    /** Tokens spent on answers that were rejected before the chain ran out. */
    readonly tokens = 0
  ) {
    super(errors.length ? `All models failed: ${errors.join(" | ")}` : "No language model is configured.");
    this.name = "LlmUnavailableError";
  }
}

export class LlmAbortedError extends Error {
  constructor() {
    super("The audit was cancelled.");
    this.name = "LlmAbortedError";
  }
}

const KEY_PATTERNS = [
  /AIza[0-9A-Za-z_\-]{10,}/g,
  /AQ\.[0-9A-Za-z_\-]{10,}/g,
  /sk-[0-9A-Za-z_\-]{10,}/g,
  /gh[pousr]_[0-9A-Za-z_]{20,}/g,
  /github_pat_[0-9A-Za-z_]{20,}/g,
  /(api[_-]?key["'=:\s]+)[^\s"',&]+/gi,
];

/**
 * Removes credentials from text that may reach logs or the UI: every key configured on this
 * server, and anything shaped like a provider or GitHub token. Visitor BYOK keys are never
 * persisted in process memory; every accepted BYOK prefix matches KEY_PATTERNS above.
 */
export function redact(text: string): string {
  let out = text;
  for (const key of [config.llm.googleApiKey, config.llm.openaiApiKey, config.llm.anthropicApiKey, config.llm.deepseekApiKey, config.githubToken]) {
    if (key) out = out.split(key).join("[redacted]");
  }
  for (const re of KEY_PATTERNS) out = out.replace(re, (m, p1) => (typeof p1 === "string" && m.startsWith(p1) ? `${p1}[redacted]` : "[redacted]"));
  return out;
}

/** Gemini keys: the classic "AIza…" form, and the "AQ.…" form Google issues for newer keys. */
const GOOGLE_KEY = /^(?:AIza[0-9A-Za-z_\-]{30,120}|AQ\.[0-9A-Za-z_\-]{20,200})$/;
/** Anthropic keys have a prefix of their own inside the "sk-" family. */
const ANTHROPIC_KEY = /^sk-ant-[0-9A-Za-z_\-]{20,240}$/;
/** OpenAI and DeepSeek keys share the "sk-" prefix, so the prefix alone cannot tell them apart. */
const SK_KEY = /^sk-(?!ant-)[0-9A-Za-z_\-]{20,240}$/;

/**
 * Provider of a user-supplied key. `hint` is the provider the client named (x-byok-provider);
 * without it the well-known prefix decides, and a plain "sk-" key is taken as OpenAI.
 */
export function detectByokProvider(key: string, hint?: string | null): ProviderName | null {
  const k = key.trim();
  const named = hint ? PROVIDER_ALIASES[hint.trim().toLowerCase()] : undefined;
  if (hint && !named) return null;
  if (named === "google") return GOOGLE_KEY.test(k) ? "google" : null;
  if (named === "anthropic") return ANTHROPIC_KEY.test(k) ? "anthropic" : null;
  if (named) return SK_KEY.test(k) ? named : null;
  if (GOOGLE_KEY.test(k)) return "google";
  if (ANTHROPIC_KEY.test(k)) return "anthropic";
  if (SK_KEY.test(k)) return "openai";
  return null;
}

export function providerModels(name: ProviderName, apiKey: string): ProviderModels {
  const ids = config.llm.models[name];
  const make =
    name === "google"
      ? createGoogleGenerativeAI({ apiKey })
      : name === "openai"
        ? createOpenAI({ apiKey })
        : name === "anthropic"
          ? // The address is explicit because the SDK would otherwise follow ANTHROPIC_BASE_URL, which
            // other tools on a developer's machine set in a form it cannot use.
            createAnthropic({ apiKey, baseURL: "https://api.anthropic.com/v1" })
          : createDeepSeek({ apiKey });
  return {
    name,
    fast: { provider: name, modelId: ids.fast, model: make(ids.fast) },
    reasoning: { provider: name, modelId: ids.reasoning, model: make(ids.reasoning) },
  };
}

function serverKey(name: ProviderName): string | undefined {
  return { google: config.llm.googleApiKey, openai: config.llm.openaiApiKey, anthropic: config.llm.anthropicApiKey, deepseek: config.llm.deepseekApiKey }[name];
}

/** Providers the server has a key for, in ring order. */
export function configuredProviders(): ProviderName[] {
  return config.llm.mode === "off" ? [] : PROVIDER_RING.filter((name) => !!serverKey(name));
}

/**
 * Model access for one audit. A BYOK request uses only its own provider, so a bogus key can
 * never draw on the server's quota (BYOK requests get a looser rate limit).
 */
export function createLlmContext(opts: { byokKey?: string | null; byokProvider?: string | null; signal?: AbortSignal; onByokAuthFailed?: () => void } = {}): LlmContext {
  const base = { routing: parseRouting(config.llm.routing), down: new Map<string, string>(), signal: opts.signal, onByokAuthFailed: opts.onByokAuthFailed };
  const off: LlmContext = { ...base, enabled: false, byok: null, providers: [] };
  if (config.llm.mode === "off") return off;
  const byokKey = opts.byokKey?.trim();
  if (byokKey) {
    const provider = detectByokProvider(byokKey, opts.byokProvider);
    if (!provider) return off;
    return { ...base, enabled: true, byok: provider, providers: [providerModels(provider, byokKey)] };
  }
  const providers = configuredProviders().map((name) => providerModels(name, serverKey(name)!));
  // Failures of the server's own keys seen by earlier audits and still cooling down.
  for (const [key, c] of activeCooldowns()) base.down.set(key, c.why);
  return { ...base, enabled: providers.length > 0, byok: null, providers };
}

/**
 * Failures of the server's keys remembered across audits: key as in `LlmContext.down`. A model
 * out of quota fails the same way for the next audit, so that audit skips it instead of paying
 * for the failed call again; when the time is up the model gets a new chance.
 */
const cooldowns = new Map<string, { until: number; why: string }>();

const COOLDOWN_MS = { auth: 30 * 60_000, unknownModel: 30 * 60_000, billing: 20 * 60_000, quota: 10 * 60_000, transient: 2 * 60_000 };

function activeCooldowns(now = Date.now()): [string, { until: number; why: string }][] {
  for (const [key, c] of cooldowns) if (c.until <= now) cooldowns.delete(key);
  return [...cooldowns];
}

/** What the server's keys cannot use right now (for /api/health). */
export function coolingDown(): { target: string; why: string; retryInSec: number }[] {
  const now = Date.now();
  return activeCooldowns(now).map(([target, c]) => ({ target, why: c.why, retryInSec: Math.ceil((c.until - now) / 1000) }));
}

/** Test hook: forget every remembered failure. */
export function resetCooldowns() {
  cooldowns.clear();
}

const modelKey = (ref: Pick<ModelRef, "provider" | "modelId">) => `${ref.provider}:${ref.modelId}`;

/**
 * The models one call may use, in order: the agent's lead provider first (or the next
 * configured one after it in the ring), then the others. `rotation` moves the start along the
 * ring, which is how a retry is handed to a different provider. Providers and models that are
 * down are left out. A reasoning call ends with the fast model of every provider whose
 * reasoning model is down: a weaker answer from a model still beats no model at all.
 */
export function modelChain(ctx: Pick<LlmContext, "providers" | "routing" | "down">, tier: Tier, role?: AgentRole, rotation = 0): ModelRef[] {
  const n = ctx.providers.length;
  if (!n) return [];
  const lead = role ? ctx.routing[role] : ctx.providers[0].name;
  const ring = PROVIDER_RING.length;
  const leadAt = PROVIDER_RING.indexOf(lead);
  // Configured providers in ring order starting at the lead.
  const ordered: ProviderModels[] = [];
  for (let i = 0; i < ring; i++) {
    const p = ctx.providers.find((x) => x.name === PROVIDER_RING[(leadAt + i) % ring]);
    if (p) ordered.push(p);
  }
  const shift = ((rotation % n) + n) % n;
  const rotated = [...ordered.slice(shift), ...ordered.slice(0, shift)].filter((p) => !ctx.down.has(p.name));
  const usable = (ref: ModelRef) => !ctx.down.has(modelKey(ref));
  const chain = rotated.map((p) => p[tier]).filter(usable);
  if (tier === "reasoning") {
    for (const p of rotated) {
      if (!usable(p.reasoning) && p.fast.modelId !== p.reasoning.modelId && usable(p.fast)) chain.push(p.fast);
    }
  }
  return chain;
}

/** The model an agent would ask first if nothing were down. */
function intendedLead(ctx: Pick<LlmContext, "providers" | "routing">, tier: Tier, role?: AgentRole, rotation = 0): ModelRef | undefined {
  return modelChain({ ...ctx, down: new Map() }, tier, role, rotation)[0];
}

type ErrorLike = { name?: string; message?: string; statusCode?: number; lastError?: ErrorLike; cause?: ErrorLike };

/** The provider's own error: the SDK wraps it when its retries run out (`lastError`). */
function rootError(e: unknown): ErrorLike {
  const err = (e ?? {}) as ErrorLike;
  return err.lastError ?? err;
}

function describeError(e: unknown): string {
  const err = rootError(e);
  const code = err.statusCode ?? err.cause?.statusCode;
  const status = code ? `HTTP ${code} ` : "";
  const msg = err.message || err.cause?.message || String(e);
  return redact(`${status}${msg}`).replace(/\s+/g, " ").slice(0, 220);
}

/** How far a failure reaches, and for how long the server's keys remember it. */
type Outage = { scope: "provider" | "model"; cooldownMs: number };

/**
 * Whether an error means something is unusable right now, as opposed to one answer that could
 * not be used. A rejected key, an empty balance or an unreachable host takes the provider out; an unknown model,
 * a quota or rate limit, or a timeout takes out that model only (quotas are per model, and a
 * slow reasoning model says nothing about the fast one).
 */
const NON_OUTAGE_ERRORS = /(?:NoObjectGenerated|TypeValidation|JSONParse|Zod)Error/i;

function outageOf(e: unknown): Outage | null {
  const err = rootError(e);
  const names = `${err.name ?? ""} ${err.cause?.name ?? ""}`;
  const status = err.statusCode ?? err.cause?.statusCode;
  // Schema / JSON parse failures mean the model answered with bad structure, not an outage —
  // even if the quoted output mentions SQL terms such as "lock_timeout" or "api_key".
  if (!status && NON_OUTAGE_ERRORS.test(names)) return null;
  const text = `${names} ${err.message ?? ""}`;
  if (status === 401 || status === 403 || /\b(?:invalid|incorrect|missing)\s+api\s+key\b|LoadAPIKey/i.test(text)) {
    return { scope: "provider", cooldownMs: COOLDOWN_MS.auth };
  }
  // An account without credit: HTTP 402 (DeepSeek), or a 400 that says so (Anthropic). Topping up takes a while.
  if (status === 402 || /insufficient balance|credit balance is too low/i.test(text)) return { scope: "provider", cooldownMs: COOLDOWN_MS.billing };
  if (status === 404) return { scope: "model", cooldownMs: COOLDOWN_MS.unknownModel };
  if (status === 429 || /quota|rate.?limit|resource.?exhausted|too many requests/i.test(text)) return { scope: "model", cooldownMs: COOLDOWN_MS.quota };
  if (status === 408 || status === 504) return { scope: "model", cooldownMs: COOLDOWN_MS.transient };
  if (status && status >= 500) return { scope: "provider", cooldownMs: COOLDOWN_MS.transient };
  if (/(?:Timeout|Abort)Error/i.test(names) || /\b(?:timed out|request timeout|timeout exceeded|aborted due to timeout|ETIMEDOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT)\b/i.test(text)) {
    return { scope: "model", cooldownMs: COOLDOWN_MS.transient };
  }
  if (/ECONNREFUSED|ENOTFOUND|ECONNRESET|fetch failed/i.test(text)) return { scope: "provider", cooldownMs: COOLDOWN_MS.transient };
  return null;
}

/** Per-provider call settings. */
function callSettings(ref: ModelRef): Pick<Parameters<typeof generateText>[0], "temperature" | "maxOutputTokens" | "providerOptions"> {
  if (ref.provider === "google") return { temperature: 0.2 };
  // OpenAI's current models reason on every call and take no temperature: the SDK drops one
  // with a warning per call, so none is sent.
  if (ref.provider === "openai") return {};
  // Current Claude models refuse a temperature and think by default, and what they think
  // counts toward the output limit. Low effort keeps the call inside its timeout; the higher limit
  // keeps the thinking from cutting the answer off.
  if (ref.provider === "anthropic") return { maxOutputTokens: 16_000, providerOptions: { anthropic: { effort: "low" } } };
  // DeepSeek V4 thinks by default, and a thinking deepseek-v4-pro took 60 s on the optimizer's
  // prompt: twice the per-call timeout, so it never answered. Thinking is switched off on both
  // tiers; the answer is checked by the agent and measured by the gates either way.
  return { temperature: 0.2, providerOptions: { deepseek: { thinking: { type: "disabled" } } } };
}

export interface StructuredRequest<S extends z.ZodType, T> {
  tier: Tier;
  /** The agent asking: decides which provider leads. */
  role?: AgentRole;
  /** Moves the lead along the ring (iteration − 1 for retries). */
  rotation?: number;
  schema: S;
  name: string;
  description?: string;
  instructions: string;
  prompt: string;
  maxOutputTokens?: number;
  /**
   * The agent's own check of a schema-valid answer: returns the value to use, or a string
   * saying why the answer is rejected. A rejected answer is handed to the next model.
   */
  accept?: (out: z.infer<S>) => T | string | Promise<T | string>;
}

/**
 * One structured-output call (`generateText` + `Output.object`), walking the model chain until
 * a model returns an object that validates against the schema and passes the agent's check.
 */
export async function generateStructured<S extends z.ZodType, T = z.infer<S>>(ctx: LlmContext, req: StructuredRequest<S, T>): Promise<StructuredResult<T>> {
  const candidates = () => (ctx.enabled ? modelChain(ctx, req.tier, req.role, req.rotation) : []);
  if (!candidates().length) {
    throw new LlmUnavailableError(ctx.enabled ? [...ctx.down].map(([target, why]) => `${downLabel(target)} skipped for this audit: ${why}`) : []);
  }
  // The lead is known to be down (earlier in this audit, or remembered from a recent one).
  const lead = intendedLead(ctx, req.tier, req.role, req.rotation);
  const leadWhy = lead ? (ctx.down.get(lead.provider) ?? ctx.down.get(modelKey(lead))) : undefined;
  const leadSkipped = lead && leadWhy ? `${lead.modelId}: ${leadWhy}` : undefined;
  const errors: string[] = [];
  const tried = new Set<string>();
  let spent = 0;
  for (;;) {
    // Recomputed every round: a failure can take a model or a provider out, and can bring in
    // the fast model that stands in for a reasoning model that just went down.
    const open = candidates().filter((r) => !tried.has(modelKey(r)));
    const ref = open[0];
    if (!ref) break;
    tried.add(modelKey(ref));
    if (ctx.signal?.aborted) throw new LlmAbortedError();
    const t0 = performance.now();
    let rawOutput: unknown;
    let rawUsage: { totalTokens?: number; inputTokens?: number; outputTokens?: number } | undefined;
    try {
      const res = await generateText({
        model: ref.model,
        instructions: req.instructions,
        prompt: req.prompt,
        output: Output.object({ schema: req.schema, name: req.name, description: req.description }),
        maxOutputTokens: req.maxOutputTokens ?? 4096,
        // With a backup waiting, a failed call goes straight to it; only the last model retries.
        maxRetries: open.length > 1 ? 0 : 1,
        timeout: config.llm.timeoutMs,
        abortSignal: ctx.signal,
        ...callSettings(ref),
      });
      rawOutput = res.output;
      rawUsage = res.usage;
    } catch (e) {
      if (ctx.signal?.aborted) throw new LlmAbortedError();
      const why = describeError(e);
      errors.push(`${ref.modelId}: ${why}`);
      const outage = outageOf(e);
      if (outage) {
        const target = outage.scope === "provider" ? ref.provider : modelKey(ref);
        ctx.down.set(target, why);
        // Only the server's own keys are remembered: a visitor's key says nothing about them.
        if (!ctx.byok) cooldowns.set(target, { until: Date.now() + outage.cooldownMs, why });
        else if (outage.cooldownMs === COOLDOWN_MS.auth) ctx.onByokAuthFailed?.();
      }
      continue;
    }
    const tokens = rawUsage?.totalTokens ?? (rawUsage?.inputTokens ?? 0) + (rawUsage?.outputTokens ?? 0);
    if (Number.isFinite(tokens)) spent += tokens;
    let output = rawOutput as T;
    if (req.accept) {
      try {
        const accepted = await req.accept(rawOutput as z.infer<S>);
        if (typeof accepted === "string") {
          errors.push(`${ref.modelId}: answer rejected (${accepted.slice(0, 200)})`);
          continue;
        }
        output = accepted;
      } catch (e) {
        if (ctx.signal?.aborted) throw new LlmAbortedError();
        errors.push(`${ref.modelId}: answer check failed (${describeError(e)})`);
        continue;
      }
    }
    return {
      output,
      model: ref.modelId,
      provider: ref.provider,
      tokens: spent,
      latencyMs: Math.round(performance.now() - t0),
      fallback: errors.length > 0,
      errors,
      leadSkipped,
    };
  }
  throw new LlmUnavailableError(leadSkipped ? [`${leadSkipped} (skipped)`, ...errors] : errors, spent);
}

function downLabel(target: string): string {
  const [provider, model] = target.split(":");
  return model ?? PROVIDER_LABELS[provider as ProviderName] ?? target;
}

/** The model that would answer first for an agent (for headers and health). */
export function modelLabel(ctx: LlmContext, tier: Tier, role?: AgentRole): string {
  return modelChain(ctx, tier, role)[0]?.modelId ?? "deterministic-engine";
}
