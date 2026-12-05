import { z } from "zod";
import type { AuditLab } from "../engine/lab";
import { describeSeedPlan, SeedError, type SeedHintColumn, type SeedHints, type SeedPlan, type SeedResult } from "../engine/seeder";
import type { ToolEvent } from "../engine/types";
import type { LlmContext } from "../llm/providers";
import { agentCall, clip, oneLine, type AgentRun } from "./common";

/**
 * SeederAgent: the model proposes value distributions (vocabularies, skew, NULL fractions);
 * the deterministic generator compiles them into generate_series SQL that respects every
 * constraint and keeps workload-filtered values selective. A failing attempt is fed back to
 * the model (at most 2 retries), then the purely deterministic generator takes over.
 */

const HintSchema = z.object({
  rationale: z.string().describe("One or two sentences on the distributions chosen."),
  columns: z
    .array(
      z.object({
        table: z.string(),
        column: z.string(),
        values: z
          .array(z.object({ value: z.string(), weight: z.number().describe("Relative frequency, > 0.") }))
          .describe("Categorical vocabulary for text, enum or boolean columns (empty array when not applicable)."),
        nullFraction: z.number().nullable().describe("Share of NULLs for nullable columns, 0.05–0.15 is typical; null to keep the default."),
      })
    )
    .describe("Hints for categorical and nullable columns only. Never for keys, numbers or timestamps."),
});

export interface SeederHooks {
  thought: (run: AgentRun<unknown>, message: string, detail?: string) => void;
  tool: (e: ToolEvent) => void;
  checkpoint: () => void;
  onTable?: (table: string, rows: number, ms: number) => void;
}

export interface SeederOutcome {
  plan: SeedPlan;
  result: SeedResult;
  usedHints: boolean;
  attempts: number;
  runs: AgentRun<unknown>[];
}

function tableSketch(lab: AuditLab, targetRows: number): string {
  return lab.baseline.tables
    .map((t) => {
      const cols = t.columns
        .map((c) => `  ${c.name} ${c.type}${c.notNull ? " NOT NULL" : ""}${c.enumLabels?.length ? ` ENUM(${c.enumLabels.join(", ")})` : ""}`)
        .join("\n");
      const checks = t.constraints.filter((c) => c.type === "c" || c.type === "f" || c.type === "u").map((c) => `  ${c.def}`);
      return `${t.name}:\n${cols}${checks.length ? `\n${checks.join("\n")}` : ""}`;
    })
    .join("\n")
    .concat(`\n(target: about ${targetRows} rows in the largest table)`);
}

function acceptHints(lab: AuditLab, out: z.infer<typeof HintSchema>): SeedHints | string {
  const byTable = new Map<string, SeedHintColumn[]>();
  for (const h of out.columns) {
    const t = lab.baseline.tables.find((x) => x.name === h.table || x.qualified === h.table);
    const c = t?.columns.find((x) => x.name === h.column);
    if (!t || !c) continue;
    const pk = t.constraints.some((k) => k.type === "p" && k.columns.includes(c.name));
    const hint: SeedHintColumn = { column: c.name };
    const cat = c.category;
    if (h.values.length && !pk) {
      if (cat === "B") {
        const w = (v: string) => h.values.filter((x) => x.value.toLowerCase() === v).reduce((s, x) => s + Math.max(0, x.weight), 0);
        const tw = w("true");
        const fw = w("false");
        if (tw + fw > 0) hint.values = [{ value: "true", weight: tw / (tw + fw) }];
      } else if (cat === "S" || cat === "E") {
        const seen = new Set<string>();
        const vals = h.values
          .filter((v) => Number.isFinite(v.weight) && v.weight > 0 && v.value.length > 0)
          .filter((v) => (c.maxLength ? v.value.length <= c.maxLength : v.value.length <= 64))
          .filter((v) => (cat === "E" ? (c.enumLabels ?? []).includes(v.value) : true))
          .filter((v) => (seen.has(v.value) ? false : (seen.add(v.value), true)))
          .slice(0, 12)
          .map((v) => ({ value: v.value, weight: Math.min(100, v.weight) }));
        if (vals.length) hint.values = vals;
      }
    }
    if (h.nullFraction !== null && Number.isFinite(h.nullFraction) && !c.notNull && !pk) {
      hint.nullFraction = Math.min(0.3, Math.max(0, h.nullFraction));
    }
    if (!hint.values && hint.nullFraction === undefined) continue;
    const list = byTable.get(t.qualified) ?? [];
    list.push(hint);
    byTable.set(t.qualified, list);
  }
  if (!byTable.size) return "no usable column hints (unknown columns or non-categorical types)";
  return { tables: [...byTable].map(([table, columns]) => ({ table, columns })), rationale: oneLine(out.rationale, 300) };
}

function describeHints(h: SeedHints): string {
  return (h.tables ?? [])
    .flatMap((t) =>
      (t.columns ?? []).map((c) => {
        const vals = c.values?.length ? c.values.map((v) => `${v.value}:${Math.round(v.weight * 100) / 100}`).join(", ") : "";
        return `${t.table}.${c.column}${vals ? ` {${vals}}` : ""}${c.nullFraction !== undefined ? ` NULL ${Math.round(c.nullFraction * 100)}%` : ""}`;
      })
    )
    .join("\n");
}

/** `retry` > 0 hands the repair to the next provider in the ring instead of the one whose hints failed. */
async function askForHints(ctx: LlmContext, lab: AuditLab, targetRows: number, previousError?: string, retry = 0): Promise<AgentRun<SeedHints | null>> {
  return agentCall<typeof HintSchema, SeedHints | null>(
    ctx,
    {
      role: "seeder",
      rotation: retry,
      tier: "fast",
      schema: HintSchema,
      name: "SeedHints",
      description: "Value distributions for synthetic PostgreSQL test data.",
      instructions:
        "You are SeederAgent inside SchemaPilot. Synthetic rows are generated with generate_series by a deterministic engine that already handles keys, foreign keys, numbers, timestamps (one-year range) and CHECK constraints, " +
        "and keeps every literal the workload filters on as a selective minority. Your job is realism for the remaining values: skewed categorical vocabularies (hot values plus a long tail) for text/enum/boolean columns, " +
        "and NULL fractions of 5–15% for nullable columns. Use only columns that exist; respect CHECK lists, enum labels and varchar lengths.",
      prompt: [
        "## Tables",
        tableSketch(lab, targetRows),
        "## Workload (filtered literals stay selective)",
        clip(lab.input.workloadSql, 3000),
        previousError ? `## Your previous hints failed to seed\n${previousError}\nFix the hints so the data satisfies every constraint.` : "",
      ].join("\n"),
      maxOutputTokens: 2000,
    },
    (out) => acceptHints(lab, out),
    () => null
  );
}

export async function runSeeder(ctx: LlmContext, lab: AuditLab, targetRows: number, hooks: SeederHooks): Promise<SeederOutcome> {
  const runs: AgentRun<unknown>[] = [];
  let hints: SeedHints | null = null;
  if (ctx.enabled) {
    const run = await askForHints(ctx, lab, targetRows);
    runs.push(run);
    hints = run.value;
    hooks.thought(
      run,
      hints ? `Proposed realistic distributions for ${(hints.tables ?? []).reduce((n, t) => n + (t.columns?.length ?? 0), 0)} column(s): ${hints.rationale ?? ""}` : `No usable distribution hints (${run.note ?? "model unavailable"}); the deterministic generator decides every column.`,
      hints ? describeHints(hints) : undefined
    );
  }

  let attempts = 0;
  for (;;) {
    hooks.checkpoint();
    attempts++;
    const t0 = performance.now();
    try {
      const { plan, result } = await lab.seed(hints, hooks.onTable);
      hooks.tool({
        tool: "pglite_exec",
        durationMs: performance.now() - t0,
        ok: true,
        summary: `Seeded ${result.totalRows.toLocaleString("en-US")} rows across ${plan.tables.length} table${plan.tables.length === 1 ? "" : "s"} in ${result.durationMs} ms with generate_series${hints ? " (agent distributions)" : " (deterministic generator)"}, then VACUUM ANALYZE`,
        detail: describeSeedPlan(plan, result).join("\n"),
      });
      return { plan, result, usedHints: Boolean(hints), attempts, runs };
    } catch (e) {
      if (!(e instanceof SeedError) || !hints) throw e;
      const error = e.message;
      hooks.tool({ tool: "pglite_exec", durationMs: performance.now() - t0, ok: false, summary: `Seeding attempt ${attempts} failed: ${oneLine(error, 160)}` });
      await lab.resetData();
      if (attempts <= 2 && ctx.enabled) {
        const retry = await askForHints(ctx, lab, targetRows, error, attempts);
        runs.push(retry);
        hints = retry.value;
        hooks.thought(
          retry,
          hints ? `Revised the distributions after the PostgreSQL error (retry ${attempts}/2).` : "Could not repair the hints; falling back to the deterministic generator.",
          hints ? describeHints(hints) : retry.note
        );
      } else {
        hints = null;
        hooks.thought(
          { value: null, author: "deterministic", model: "deterministic-engine", tokens: 0, latencyMs: 0, fallback: true },
          "Agent distributions failed twice; the deterministic generator seeds from column metadata instead."
        );
      }
    }
  }
}
