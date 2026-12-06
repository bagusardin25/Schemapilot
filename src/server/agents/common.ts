import type { z } from "zod";
import { generateStructured, LlmAbortedError, LlmUnavailableError, redact, type AgentRole, type LlmContext, type Tier } from "../llm/providers";

/** What one agent call produced, and who produced it. */
export interface AgentRun<T> {
  value: T;
  author: "llm" | "deterministic";
  /** Model ID, or "deterministic-engine". */
  model: string;
  tokens: number;
  latencyMs: number;
  /** The lead model did not answer (a backup model or the deterministic engine did). */
  fallback: boolean;
  /** Why the fallback happened, sanitized. */
  note?: string;
  /** The lead model was not asked because it is known to be down (quota, bad key, …), with why. */
  leadSkipped?: string;
}

export const DETERMINISTIC = "deterministic-engine";

export interface AgentSpec<S extends z.ZodType> {
  /** The agent asking: decides which provider leads the call. */
  role: AgentRole;
  tier: Tier;
  /** Hands the call to the next provider(s) in the ring: iteration − 1 on a retry. */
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

const ALLOWED_DIGIT_TOKENS = /\b(?:Gate|Phase|Iteration|Iter|Q|W)\s?\d{1,2}\b|SHA-256|\bp\d{2}\b/gi;

const UNITS: [RegExp, string][] = [
  [/^(?:ms|msec|milliseconds?)$/i, "ms"],
  [/^(?:µs|us|microseconds?)$/i, "us"],
  [/^(?:s|secs?|seconds?)$/i, "s"],
  [/^(?:min|mins|minutes?)$/i, "min"],
  [/^(?:h|hrs?|hours?)$/i, "h"],
  [/^%$/, "%"],
  [/^x$/i, "x"],
  [/^rows?$/i, "rows"],
  [/^(?:blocks?|buffers?|pages?)$/i, "blocks"],
  [/^(?:kb|mb|gb)$/i, "bytes"],
];
const COUNT_UNITS = new Set(["rows", "blocks"]);
const QUANTITY = /(\d[\d,]*(?:\.\d+)?)\s*(ms|msec|milliseconds?|µs|us|microseconds?|secs?|seconds?|s\b|mins?|minutes?|hrs?|hours?|h\b|%|x\b|rows?|blocks?|buffers?|pages?|kb|mb|gb)?/gi;

function normalizeNumber(n: string): string {
  const plain = n.replace(/,/g, "");
  const v = Number(plain);
  return Number.isFinite(v) ? String(v) : plain;
}

function canonicalUnit(u: string | undefined): string | null {
  if (!u) return null;
  for (const [re, c] of UNITS) if (re.test(u.trim())) return c;
  return null;
}

/** Numbers in a text with their unit when one follows ("3.94 ms" → {n: "3.94", unit: "ms"}). */
export function quantitiesIn(text: string): { n: string; unit: string | null }[] {
  const cleaned = text.replace(ALLOWED_DIGIT_TOKENS, " ");
  return [...cleaned.matchAll(QUANTITY)].map((m) => ({ n: normalizeNumber(m[1]), unit: canonicalUnit(m[2]) }));
}

/** Numeric tokens in a text, normalized ("50,000" → "50000", "1.50" → "1.5"). */
export function numbersIn(text: string): string[] {
  return quantitiesIn(text).map((q) => q.n);
}

/**
 * The guard against invented measurements. A duration, percentage or ratio must appear in the
 * facts with the same unit ("42 minutes" is rejected even if 42 appears elsewhere); a count
 * (rows, blocks) or bare number must appear in the facts; bare numbers up to 10 are allowed.
 */
export function numbersGrounded(text: string, facts: Iterable<string | number>): boolean {
  const pairs = new Set<string>();
  const numbers = new Set<string>();
  for (const f of facts) {
    for (const q of quantitiesIn(String(f))) {
      numbers.add(q.n);
      if (q.unit) pairs.add(`${q.n}|${q.unit}`);
    }
  }
  return quantitiesIn(text).every((q) => {
    if (!q.unit) return Number(q.n) <= 10 || numbers.has(q.n);
    if (COUNT_UNITS.has(q.unit)) return numbers.has(q.n);
    return pairs.has(`${q.n}|${q.unit}`);
  });
}

/** Collapses whitespace and trims to a length, breaking at a word boundary when clipped. */
export function oneLine(text: string, max = 400): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, Math.max(1, max - 1));
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[,;:\-\s]+$/, "")}…`;
}
