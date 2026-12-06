import { z } from "zod";
import type { AuditLab } from "../engine/lab";
import type { LockFinding } from "../engine/locks";
import type { LlmContext } from "../llm/providers";
import { agentCall, clip, DETERMINISTIC, numbersGrounded, oneLine, type AgentRun } from "./common";

/**
 * LockAuditorAgent: the deterministic lock classifier decides what is hazardous (rule, lock
 * mode, severity, blocking); the model only explains the production-traffic impact of each
 * finding, and may not change a verdict or invent a measurement.
 */

const AuditSchema = z.object({
  summary: z.string().describe("Two sentences on what would happen to production traffic if the migration ran as written."),
  hazards: z
    .array(
      z.object({
        id: z.string().describe("Finding id, exactly as given."),
        impact: z.string().describe("Production impact of this statement for the given workload: which reads/writes queue behind which lock, and for how long relative to table size. Use only numbers from the facts."),
      })
    )
    .describe("One entry per finding id."),
});

export interface LockAudit {
  findings: LockFinding[];
  summary: string;
}

function deterministicSummary(findings: LockFinding[], rows: number): string {
  if (!findings.length) return "No lock hazards: every statement of the migration is safe to run online.";
  const blocking = findings.filter((f) => f.blocking);
  const rules = [...new Set(findings.map((f) => f.rule))];
  return oneLine(
    `${findings.length} lock hazard${findings.length === 1 ? "" : "s"} in the migration as written (${blocking.length} blocking: ${rules.join(", ")}), confirmed by replaying it on ${rows.toLocaleString("en-US")} rows. ` +
      (blocking.length ? "Run as written, writes to the affected tables would queue behind ACCESS EXCLUSIVE or SHARE locks for the duration of each statement." : "None of them blocks traffic."),
    500
  );
}

export async function runLockAuditor(ctx: LlmContext, lab: AuditLab, findings: LockFinding[]): Promise<AgentRun<LockAudit>> {
  const rows = Object.values(lab.rowsByTable).reduce((a, b) => a + b, 0);
  const base: LockAudit = { findings, summary: deterministicSummary(findings, rows) };
  if (!findings.length) {
    return { value: base, author: "deterministic", model: DETERMINISTIC, tokens: 0, latencyMs: 0, fallback: false };
  }
  const writes = lab.workload.filter((q) => q.type === "WRITE");
  const facts = [
    JSON.stringify(lab.rowsByTable),
    ...findings.flatMap((f) => [f.statement, f.evidence ?? "", f.impact, f.remediation]),
    ...writes.map((w) => w.sql),
    String(rows),
  ];
  const payload = findings.map((f) => ({
    id: f.id,
    rule: f.rule,
    severity: f.severity,
    blocking: f.blocking,
    lockMode: f.lockMode,
    table: f.table,
    statement: clip(f.statement, 400),
    evidence: f.evidence,
    remediation: f.remediation,
  }));
  return agentCall(
    ctx,
    {
      role: "lock_auditor",
      // The findings are deterministic; the model only words their impact, so a fast model does.
      tier: "fast",
      schema: AuditSchema,
      name: "LockImpact",
      description: "Production impact of lock hazards found by a deterministic classifier.",
      instructions:
        "You are LockAuditorAgent inside SchemaPilot. A deterministic classifier (non-LLM) found the lock hazards below and replayed the migration on realistic data. " +
        "Explain each finding's impact on production traffic concretely in 1-2 concise sentences (which workload writes/reads block, lock queueing behind ACCESS EXCLUSIVE, connection pile-ups). " +
        "Do not change severities or rules. Every number you write must come from the facts.",
      prompt: [
        "## Findings",
        JSON.stringify(payload, null, 1),
        "## Rows per table (seeded sandbox)",
        JSON.stringify(lab.rowsByTable),
        "## Workload writes (production traffic on these tables)",
        writes.map((w) => `${w.id}: ${clip(w.sql, 300)}`).join("\n") || "(none)",
      ].join("\n"),
      maxOutputTokens: 2000,
    },
    (out) => {
      const byId = new Map(out.hazards.map((h) => [h.id, oneLine(h.impact, 480)]));
      let enriched = 0;
      const merged = findings.map((f) => {
        const impact = byId.get(f.id);
        if (!impact || !numbersGrounded(impact, facts)) return f;
        enriched++;
        return { ...f, impact };
      });
      if (!enriched) return "no finding received a grounded impact explanation";
      const summary = oneLine(out.summary, 500);
      return { findings: merged, summary: summary && numbersGrounded(summary, facts) ? summary : base.summary };
    },
    () => base
  );
}
