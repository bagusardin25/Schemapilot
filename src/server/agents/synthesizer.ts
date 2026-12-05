import { z } from "zod";
import type { LlmContext } from "../llm/providers";
import { agentCall, oneLine, type AgentRun } from "./common";

/**
 * SynthesisAgent: turns the measured gate results into an executive summary and a rollout
 * plan. The model never writes a number: it writes {{PLACEHOLDERS}} that the engine fills
 * with measured values, and any digit outside a placeholder rejects the text (PRD: "tanpa
 * mengarang angka baru").
 */

export interface Synthesis {
  executiveSummary: string;
  rolloutSteps: string[];
}

export interface SynthesisFacts {
  status: "verified" | "partial";
  /** Placeholder name → measured value with its unit, e.g. SPEEDUP → "16.2x". */
  values: Record<string, string>;
  /** Plain-text account of what happened (gate verdicts, strategies, hazards). */
  narrative: string;
  /** Deterministic text used when the model is unavailable or breaks the rules. */
  fallback: Synthesis;
}

const SynthesisSchema = z.object({
  executiveSummary: z
    .string()
    .describe("3-4 sentences for a pull-request reviewer: what was wrong, what the patch does, what was proven. Use {{PLACEHOLDERS}} for every number; never type digits."),
  rolloutSteps: z.array(z.string()).describe("3-6 ordered production rollout steps for this patch. Use {{PLACEHOLDERS}} for any number; never type digits."),
});

const PLACEHOLDER = /\{\{\s*([A-Z_]+)\s*\}\}/g;
/**
 * Digits that are names, not measurements: gate / phase / query labels, SHA-256, SQL type
 * modifiers such as NUMERIC(18,2) or VARCHAR(60), and PostgreSQL version names.
 */
const ALLOWED_TOKENS =
  /\b(?:Gate|Phase|Iteration|Step|Q|W)\s?\d{1,2}\b|SHA-256|\block_timeout\s*(?:=\s*['"]?\d{1,3}\s*(?:ms|s)['"]?|\(\s*\d{1,3}\s*(?:ms|s)\s*\))|\b(?:NUMERIC|DECIMAL|VARCHAR|CHAR|CHARACTER VARYING|TIMESTAMP|TIMESTAMPTZ|TIME|BIT|INT|FLOAT)\s?\(\s?\d{1,4}(?:\s?,\s?\d{1,3})?\s?\)|\b(?:INT|FLOAT)[248]\b|\b(?:PostgreSQL|Postgres|PG)\s?\d{1,2}\b/gi;

/** Fills placeholders, or explains why the text is not acceptable. */
export function fillPlaceholders(text: string, values: Record<string, string>): string | { error: string } {
  const unknown = [...text.matchAll(PLACEHOLDER)].map((m) => m[1]).filter((n) => !(n in values));
  if (unknown.length) return { error: `unknown placeholder(s): ${[...new Set(unknown)].join(", ")}` };
  const stripped = text.replace(PLACEHOLDER, " ").replace(ALLOWED_TOKENS, " ");
  const digit = stripped.match(/\d+(?:[.,]\d+)?/);
  if (digit) return { error: `contains a number written by the model ("${digit[0]}")` };
  return text.replace(PLACEHOLDER, (_m, n: string) => values[n]);
}

export async function runSynthesizer(ctx: LlmContext, facts: SynthesisFacts): Promise<AgentRun<Synthesis>> {
  const names = Object.keys(facts.values);
  return agentCall(
    ctx,
    {
      role: "synthesizer",
      tier: "fast",
      schema: SynthesisSchema,
      name: "ProofSummary",
      description: "Executive summary and rollout plan for a verified (or partially verified) migration patch.",
      instructions:
        "You are SynthesisAgent inside SchemaPilot, writing for engineers reviewing a pull request. Every number was measured by deterministic gates; you must not write any digit yourself. " +
        `Insert measured values only through these placeholders, written exactly as {{NAME}}: ${names.join(", ")}. ` +
        (facts.status === "verified"
          ? "The patch passed all three gates: be precise and confident, no marketing language."
          : "The patch did NOT pass every gate: say plainly which gate failed and that it should not be merged as is."),
      prompt: `## Status: ${facts.status.toUpperCase()}\n## What happened\n${facts.narrative}\n## Placeholder values (for your understanding only — write the placeholder, not the value)\n${names
        .map((n) => `{{${n}}} = ${facts.values[n]}`)
        .join("\n")}`,
      maxOutputTokens: 1500,
    },
    (out) => {
      const summary = fillPlaceholders(oneLine(out.executiveSummary, 1200), facts.values);
      if (typeof summary !== "string") return `executive summary ${summary.error}`;
      const steps: string[] = [];
      for (const s of out.rolloutSteps.slice(0, 6)) {
        const filled = fillPlaceholders(oneLine(s, 320), facts.values);
        if (typeof filled !== "string") return `rollout step ${filled.error}`;
        if (filled) steps.push(filled);
      }
      if (summary.length < 40 || steps.length < 2) return "too short";
      return { executiveSummary: summary, rolloutSteps: steps };
    },
    () => facts.fallback
  );
}
