import { z } from "zod";
import { diffCatalogs } from "../engine/introspect";
import type { AuditLab } from "../engine/lab";
import type { LlmContext } from "../llm/providers";
import { agentCall, clip, numbersGrounded, oneLine, type AgentRun } from "./common";

/** ProfilerAgent output (PRD: SchemaProfileSchema). */
export interface SchemaProfile {
  domain: string;
  summary: string;
  tables: { table: string; columns: number; indexes: number; foreignKeys: number; role: "fact" | "parent"; hot: boolean }[];
  criticalColumns: { table: string; column: string; why: string }[];
  workload: { reads: number; writes: number; hotTables: string[]; pattern: string };
  risks: string[];
}

const ProfileSchema = z.object({
  domain: z.string().describe("Business domain in 2-5 words, e.g. 'E-commerce order processing'."),
  summary: z.string().describe("Two or three sentences: what the schema stores, the hot read/write paths, and what the migration changes."),
  criticalColumns: z
    .array(z.object({ table: z.string(), column: z.string(), why: z.string().describe("Which query uses it and how (filter, join, sort).") }))
    .describe("Up to 8 columns whose filtering, joining or sorting drives the workload's cost. Only columns that exist in the schema."),
  risks: z.array(z.string()).describe("Up to 4 concrete performance or availability risks visible in the inputs. No numbers that are not in the facts."),
});

const DOMAINS: [RegExp, string][] = [
  [/ledger|account|payment|transaction|invoice|balance/i, "Financial ledger"],
  [/order|cart|product|checkout|inventory|sku/i, "E-commerce orders"],
  [/event|telemetry|metric|pageview|^logs?$|_logs?$/i, "Product analytics"],
  [/tenant|workspace|organization|org_/i, "Multi-tenant SaaS"],
  [/lead|contact|deal|opportunit|pipeline/i, "CRM / sales pipeline"],
  [/patient|appointment|clinic|prescription/i, "Healthcare records"],
  [/course|student|lesson|enrollment/i, "Education platform"],
  [/booking|reservation|listing|propert/i, "Listings & bookings"],
  [/user|profile|member/i, "User accounts"],
];

/** The domain(s) most of the table names point to; ties are reported together rather than guessed. */
function guessDomain(tableNames: string[]): string {
  const scored = DOMAINS.map(([re, label]) => ({ label, n: tableNames.filter((t) => re.test(t)).length }))
    .filter((d) => d.n > 0)
    .sort((a, b) => b.n - a.n);
  if (!scored.length) return "PostgreSQL application";
  return scored
    .filter((d) => d.n === scored[0].n)
    .slice(0, 2)
    .map((d) => d.label)
    .join(" · ");
}

function deterministicProfile(lab: AuditLab): SchemaProfile {
  const referenced = new Set<string>();
  for (const t of lab.baseline.tables) for (const c of t.constraints) if (c.type === "f" && c.refTable) referenced.add(c.refTable);
  const tables = lab.baseline.tables.map((t) => ({
    table: t.name,
    columns: t.columns.length,
    indexes: t.indexes.length,
    foreignKeys: t.constraints.filter((c) => c.type === "f").length,
    role: (referenced.has(t.qualified) || referenced.has(t.name) ? "parent" : "fact") as "fact" | "parent",
    hot: lab.hotTables.has(t.qualified),
  }));

  const crit = new Map<string, { table: string; column: string; why: Set<string> }>();
  const add = (table: string, column: string, why: string) => {
    const key = `${table}.${column}`;
    const cur = crit.get(key) ?? { table, column, why: new Set<string>() };
    cur.why.add(why);
    crit.set(key, cur);
  };
  const risks: string[] = [];
  const patterns: string[] = [];
  for (const q of lab.workload) {
    const a = lab.analyses.get(q.id);
    if (!a) continue;
    if (q.type === "WRITE") {
      patterns.push(`${q.id} ${q.kind.replace("Stmt", "").toUpperCase()} ${a.dmlTarget ?? q.tables[0] ?? ""}`.trim());
      continue;
    }
    const kinds = new Set<string>();
    for (const b of a.blocks) {
      if (b.correlated) {
        kinds.add("correlated subquery");
        risks.push(`${q.id} runs a correlated subquery that is re-evaluated per outer row.`);
      }
      if (b.hasSelectStar) risks.push(`${q.id} selects every column (SELECT *), which defeats index-only scans.`);
      for (const p of b.predicates) {
        if (p.kind === "eq" || p.kind === "in" || p.kind === "bool") add(p.table, p.column, `equality in ${q.id}`);
        else if (p.kind === "range") add(p.table, p.column, `range in ${q.id}`);
        else if (p.kind === "join" || p.kind === "corr") add(p.table, p.column, `join in ${q.id}`);
        else if (p.kind === "nonsargable") {
          add(p.table, p.column, `wrapped in ${p.fn ?? "a function"} in ${q.id}`);
          risks.push(`${q.id} wraps ${p.column} in ${p.fn ?? "a function"}, so no btree index on ${p.column} can serve the predicate.`);
        }
        kinds.add(p.kind === "nonsargable" ? "non-sargable filter" : p.kind === "range" ? "range filter" : p.kind === "join" ? "join" : "equality filter");
      }
      for (const o of b.orderBy) add(o.table, o.column, `ORDER BY in ${q.id}`);
      if (b.groupBy.length) kinds.add("GROUP BY");
      if (b.aggregates.length) kinds.add("aggregate");
    }
    patterns.push(`${q.id} ${[...kinds].slice(0, 3).join(" + ") || "lookup"}`);
  }
  const reads = lab.workload.filter((q) => q.type === "READ").length;
  const writes = lab.workload.length - reads;
  const hot = [...lab.hotTables].map((t) => t.replace(/"/g, ""));
  const domain = guessDomain(lab.baseline.tables.map((t) => t.name.replace(/"/g, "")));
  const touched = new Set(diffCatalogs(lab.baseline, lab.target).flatMap((c) => ("table" in c ? [c.table] : [])));
  const hotTouched = [...lab.hotTables].filter((h) => touched.has(h)).map((t) => t.replace(/"/g, ""));
  if (hotTouched.length) risks.push(`The migration alters ${hotTouched.join(", ")}, which the workload writes to.`);
  return {
    domain,
    summary: oneLine(
      `${lab.baseline.tables.length} table${lab.baseline.tables.length === 1 ? "" : "s"} (${tables.filter((t) => t.role === "fact").map((t) => t.table).join(", ")} as fact data); ${reads} READ and ${writes} WRITE quer${lab.workload.length === 1 ? "y" : "ies"}${hot.length ? `, writes land on ${hot.join(", ")}` : ""}. The migration has ${lab.migration.length} statement${lab.migration.length === 1 ? "" : "s"}.`,
      600
    ),
    tables,
    criticalColumns: [...crit.values()].slice(0, 10).map((c) => ({ table: c.table, column: c.column, why: [...c.why].join(", ") })),
    workload: { reads, writes, hotTables: hot, pattern: patterns.join(" · ") },
    risks: [...new Set(risks)].slice(0, 5),
  };
}

export async function runProfiler(ctx: LlmContext, lab: AuditLab): Promise<AgentRun<SchemaProfile>> {
  const base = deterministicProfile(lab);
  const facts = [JSON.stringify(base), lab.input.schemaSql, lab.input.migrationSql, lab.input.workloadSql];
  return agentCall(
    ctx,
    {
      role: "profiler",
      tier: "fast",
      schema: ProfileSchema,
      name: "SchemaProfile",
      description: "Profile of a PostgreSQL schema, its proposed migration and its workload.",
      instructions:
        "You are ProfilerAgent inside SchemaPilot, a PostgreSQL migration auditor. Profile the schema and workload for the agents that follow. " +
        "Be concrete and brief. Mention only tables and columns that exist. Do not invent numbers: every number you write must appear in the inputs.",
      prompt: [
        "## Deterministic profile (facts)",
        JSON.stringify(base, null, 1),
        "## Schema DDL",
        clip(lab.input.schemaSql, 6000),
        "## Proposed migration",
        clip(lab.input.migrationSql, 3000),
        "## Workload",
        clip(lab.input.workloadSql, 4000),
      ].join("\n"),
      maxOutputTokens: 1500,
    },
    (out) => {
      const exists = (t: string, c: string) => lab.baseline.tables.some((x) => (x.name === t || x.qualified === t) && x.columns.some((col) => col.name === c));
      const summary = oneLine(out.summary, 600);
      if (!summary) return "empty summary";
      if (!numbersGrounded(summary, facts)) return "summary contains numbers that are not in the inputs";
      const critical = out.criticalColumns.filter((c) => exists(c.table, c.column)).slice(0, 8).map((c) => ({ table: c.table, column: c.column, why: oneLine(c.why, 160) }));
      const risks = out.risks.map((r) => oneLine(r, 220)).filter((r) => r && numbersGrounded(r, facts)).slice(0, 4);
      return {
        ...base,
        domain: oneLine(out.domain, 60) || base.domain,
        summary,
        criticalColumns: critical.length ? critical : base.criticalColumns,
        risks: risks.length ? risks : base.risks,
      };
    },
    () => base
  );
}
