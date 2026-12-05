import { generateText, Output, type LanguageModel } from "ai";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import type { z } from "zod";
import { config } from "../config";

/**
 * LLM access for the agents: Gemini primary, OpenAI fallback (PRD §9), or a single provider
 * when the request brings its own key. Keys never leave this module: they are not logged,
 * not stored, and redacted from every error message that could reach the trace.
 */

export type Tier = "fast" | "reasoning";
export type ProviderName = "google" | "openai";

export interface ModelRef {
  provider: ProviderName;
  modelId: string;
  model: LanguageModel;
}

export interface LlmContext {
  enabled: boolean;
  /** The request brought its own key (only that provider is used). */
  byok: ProviderName | null;
  chains: Record<Tier, ModelRef[]>;
  signal?: AbortSignal;
}

export interface StructuredResult<T> {
  output: T;
  model: string;
  provider: ProviderName;
  tokens: number;
  latencyMs: number;
  /** A model earlier in the chain failed and a later one answered. */
  fallback: boolean;
  /** Sanitized errors of the models that failed before this one answered. */
  errors: string[];
}

export class LlmUnavailableError extends Error {
  constructor(readonly errors: string[]) {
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

const KEY_PATTERNS = [/AIza[0-9A-Za-z_\-]{10,}/g, /sk-[0-9A-Za-z_\-]{10,}/g, /(api[_-]?key["'=:\s]+)[^\s"',&]+/gi];

/** Removes anything that looks like a credential from text that may reach logs or the UI. */
export function redact(text: string): string {
  let out = text;
  for (const re of KEY_PATTERNS) out = out.replace(re, (m, p1) => (typeof p1 === "string" && m.startsWith(p1) ? `${p1}[redacted]` : "[redacted]"));
  return out;
}

/** Provider of a user-supplied key, from its well-known prefix. */
export function detectByokProvider(key: string): ProviderName | null {
  const k = key.trim();
  if (/^AIza[0-9A-Za-z_\-]{30,}$/.test(k)) return "google";
  if (/^sk-[0-9A-Za-z_\-]{20,}$/.test(k)) return "openai";
  return null;
}

function google(apiKey: string, tier: Tier): ModelRef {
  const modelId = tier === "fast" ? config.llm.models.fastPrimary : config.llm.models.reasoningPrimary;
  return { provider: "google", modelId, model: createGoogleGenerativeAI({ apiKey })(modelId) };
}

function openai(apiKey: string, tier: Tier): ModelRef {
  const modelId = tier === "fast" ? config.llm.models.fastFallback : config.llm.models.reasoningFallback;
  return { provider: "openai", modelId, model: createOpenAI({ apiKey })(modelId) };
}

/**
 * Model chains for one audit. A BYOK request uses only its own provider, so a bogus key can
 * never draw on the server's quota (BYOK requests get a looser rate limit).
 */
export function createLlmContext(opts: { byokKey?: string | null; signal?: AbortSignal } = {}): LlmContext {
  const empty: Record<Tier, ModelRef[]> = { fast: [], reasoning: [] };
  if (config.llm.mode === "off") return { enabled: false, byok: null, chains: empty, signal: opts.signal };
  const byokKey = opts.byokKey?.trim();
  if (byokKey) {
    const provider = detectByokProvider(byokKey);
    if (!provider) return { enabled: false, byok: null, chains: empty, signal: opts.signal };
    const make = provider === "google" ? google : openai;
    return { enabled: true, byok: provider, chains: { fast: [make(byokKey, "fast")], reasoning: [make(byokKey, "reasoning")] }, signal: opts.signal };
  }
  const chains: Record<Tier, ModelRef[]> = { fast: [], reasoning: [] };
  for (const tier of ["fast", "reasoning"] as Tier[]) {
    if (config.llm.googleApiKey) chains[tier].push(google(config.llm.googleApiKey, tier));
    if (config.llm.openaiApiKey) chains[tier].push(openai(config.llm.openaiApiKey, tier));
  }
  return { enabled: chains.fast.length > 0, byok: null, chains, signal: opts.signal };
}

function describeError(e: unknown): string {
  const err = e as { name?: string; message?: string; statusCode?: number; cause?: { message?: string } };
  const status = err.statusCode ? `HTTP ${err.statusCode} ` : "";
  const msg = err.message || err.cause?.message || String(e);
  return redact(`${status}${msg}`).replace(/\s+/g, " ").slice(0, 220);
}

/**
 * One structured-output call (`generateText` + `Output.object`), walking the model chain
 * until a model returns an object that validates against the schema.
 */
export async function generateStructured<S extends z.ZodType>(
  ctx: LlmContext,
  req: { tier: Tier; schema: S; name: string; description?: string; instructions: string; prompt: string; maxOutputTokens?: number }
): Promise<StructuredResult<z.infer<S>>> {
  const chain = ctx.chains[req.tier];
  if (!ctx.enabled || !chain.length) throw new LlmUnavailableError([]);
  const errors: string[] = [];
  for (const ref of chain) {
    if (ctx.signal?.aborted) throw new LlmAbortedError();
    const t0 = performance.now();
    try {
      const res = await generateText({
        model: ref.model,
        instructions: req.instructions,
        prompt: req.prompt,
        output: Output.object({ schema: req.schema, name: req.name, description: req.description }),
        temperature: 0.2,
        maxOutputTokens: req.maxOutputTokens ?? 4096,
        maxRetries: 1,
        timeout: config.llm.timeoutMs,
        abortSignal: ctx.signal,
      });
      const usage = res.usage;
      const tokens = usage?.totalTokens ?? (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0);
      return {
        output: res.output as z.infer<S>,
        model: ref.modelId,
        provider: ref.provider,
        tokens: Number.isFinite(tokens) ? tokens : 0,
        latencyMs: Math.round(performance.now() - t0),
        fallback: errors.length > 0,
        errors,
      };
    } catch (e) {
      if (ctx.signal?.aborted) throw new LlmAbortedError();
      errors.push(`${ref.modelId}: ${describeError(e)}`);
    }
  }
  throw new LlmUnavailableError(errors);
}

/** Model IDs a context would use, primary first (for the report header). */
export function modelLabel(ctx: LlmContext, tier: Tier): string {
  return ctx.chains[tier][0]?.modelId ?? "deterministic-engine";
}
