import type { z } from "zod";
import { generateStructured, LlmAbortedError, LlmUnavailableError, redact, type AgentRole, type LlmContext, type Tier } from "../llm/providers";

/** What one agent call produced, and who produced it. */
export interface AgentRun<T> {
  value: T;
  author: "llm" | "deterministic";
  /** Model ID, or "rule-engine". */
  model: string;
  tokens: number;
  latencyMs: number;
  /** The lead model did not answer (a backup model or the rule engine did). */
  fallback: boolean;
  /** Why the fallback happened, sanitized. */
  note?: string;
  /** The lead model was not asked because it is known to be down (quota, bad key, …), with why. */
  leadSkipped?: string;
}

export const DETERMINISTIC = "rule-engine";

export interface AgentSpec<S extends z.ZodType> {
  /** The agent asking: decides which provider leads the call. */
  role: AgentRole;
  tier: Tier;
  /** Hands the call to the next provider(s) in the ring: attempt minus one on a retry. */
  rotation?: number;
  schema: S;
  name: string;
  description?: string;
  instructions: string;
  prompt: string;
  maxOutputTokens?: number;
}

/**
 * Runs an LLM step with schema validation, a semantic acceptance check and a deterministic
 * fallback. `accept` returns the value to use, or a string explaining why the output is
 * rejected. A rejected or failed answer is handed to the next provider; the deterministic
 * answer is used only when every configured provider has had its turn.
 */
export async function agentCall<S extends z.ZodType, T>(
  ctx: LlmContext,
  spec: AgentSpec<S>,
  accept: (out: z.infer<S>) => T | string | Promise<T | string>,
  deterministic: () => T
): Promise<AgentRun<T>> {
  const t0 = performance.now();
  if (!ctx.enabled) {
    return { value: deterministic(), author: "deterministic", model: DETERMINISTIC, tokens: 0, latencyMs: Math.round(performance.now() - t0), fallback: false };
  }
  try {
    const res = await generateStructured<S, T>(ctx, { ...spec, accept });
    return {
      value: res.output,
      author: "llm",
      model: res.model,
      tokens: res.tokens,
      latencyMs: res.latencyMs,
      fallback: res.fallback,
      note: res.errors.length ? res.errors.join(" | ") : undefined,
      leadSkipped: res.leadSkipped,
    };
  } catch (e) {
    if (e instanceof LlmAbortedError) throw e;
    const unavailable = e instanceof LlmUnavailableError;
    const note = unavailable ? e.errors.join(" | ") || e.message : redact((e as Error).message ?? String(e));
    return {
      value: deterministic(),
      author: "deterministic",
      model: DETERMINISTIC,
      tokens: unavailable ? e.tokens : 0,
      latencyMs: Math.round(performance.now() - t0),
      fallback: true,
      note: note.slice(0, 600),
    };
  }
}

/** Cuts long inputs so prompts stay small; marks the cut. */
export function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n-- … (${text.length - max} more characters omitted)`;
}

/** Collapses whitespace and trims to a length, breaking at a word boundary when clipped. */
export function oneLine(text: string, max = 400): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, Math.max(1, max - 1));
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[,;:\-\s]+$/, "")}…`;
}
