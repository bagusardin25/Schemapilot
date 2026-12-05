import { randomBytes } from "node:crypto";
import { AuditRequestSchema } from "@/lib/types";
import { config } from "@/server/config";
import { apiError, clientIp, rateLimitHeaders, readJson } from "@/server/http";
import { detectByokProvider } from "@/server/llm/providers";
import { auditTitle, executeAudit, matchPreset, type AuditRequest } from "@/server/orchestrator/pipeline";
import { registry, sweepRuns } from "@/server/orchestrator/registry";
import { AuditRun } from "@/server/orchestrator/run";
import { limiter } from "@/server/rate-limit";
import { SqlParseError, splitStatements } from "@/server/sql/parser";
import { parseWorkload } from "@/server/sql/workload";

export const runtime = "nodejs";

const FIELDS = { schemaSql: "Schema DDL", migrationSql: "Migration SQL", workloadSql: "Workload SQL" } as const;
type Field = keyof typeof FIELDS;

/** Three 50 KB fields, JSON escaping (up to 2×) and the envelope. */
const BODY_LIMIT = config.maxInputBytes * 6 + 8192;

/**
 * Parses the three inputs with PostgreSQL's grammar before anything is queued, so a typo is
 * reported (with line and column) without spending the caller's audit quota.
 */
async function precheckSql(req: AuditRequest): Promise<Response | null> {
  const checks: [Field, () => Promise<unknown[]>][] = [
    ["schemaSql", () => splitStatements(req.schemaSql, FIELDS.schemaSql)],
    ["migrationSql", () => splitStatements(req.migrationSql, FIELDS.migrationSql)],
    ["workloadSql", () => parseWorkload(req.workloadSql)],
  ];
  for (const [field, parse] of checks) {
    try {
      const stmts = await parse();
      if (!stmts.length) return apiError(400, "invalid_sql", `${FIELDS[field]} contains no SQL statements.`, { field });
    } catch (e) {
      if (e instanceof SqlParseError) {
        return apiError(400, "invalid_sql", e.message, { field, line: e.line ?? null, column: e.column ?? null, snippet: e.snippet ?? null });
      }
      throw e;
    }
  }
  return null;
}

const newId = () => randomBytes(9).toString("base64url");

/**
 * POST /api/audits — validates the request, applies the per-IP limit (guest, or the looser BYOK
 * ceiling when `x-byok-key` carries a Gemini/OpenAI key), queues the closed loop and returns
 * `{ auditId }` at once. Progress streams from /api/audits/[id]/stream.
 *
 * The BYOK key lives only in the closure handed to the pipeline: it is never stored on the run,
 * written to the report or logged.
 */
export async function POST(req: Request) {
  const body = await readJson(req, BODY_LIMIT);
  if (!body.ok) return body.response;

  const parsed = AuditRequestSchema.safeParse(body.value);
  if (!parsed.success) {
    const fieldErrors: Record<string, string> = {};
    for (const issue of parsed.error.issues) fieldErrors[String(issue.path[0] ?? "body")] ??= issue.message;
    const first = parsed.error.issues[0];
    return apiError(400, "invalid_request", first ? first.message : "Invalid audit request.", { fieldErrors });
  }
  const input = parsed.data;
  for (const field of Object.keys(FIELDS) as Field[]) {
    const bytes = Buffer.byteLength(input[field], "utf8");
    if (bytes > config.maxInputBytes) {
      return apiError(413, "input_too_large", `${FIELDS[field]} is ${(bytes / 1000).toFixed(1)} KB; the limit is ${config.maxInputBytes / 1000} KB.`, { field });
    }
  }
  const request: AuditRequest = {
    presetId: input.presetId,
    schemaSql: input.schemaSql,
    migrationSql: input.migrationSql,
    workloadSql: input.workloadSql,
    prUrl: input.prUrl || undefined,
  };

  const byokKey = req.headers.get("x-byok-key")?.trim() || null;
  const byokProvider = byokKey ? detectByokProvider(byokKey) : null;
  if (byokKey && !byokProvider) {
    return apiError(400, "invalid_byok_key", "The x-byok-key header does not look like a Google Gemini (AIza…) or OpenAI (sk-…) API key.");
  }

  const sqlProblem = await precheckSql(request);
  if (sqlProblem) return sqlProblem;

  const ip = clientIp(req);
  const lim = limiter("audits");
  const bucket = byokKey ? `byok:${ip}` : `guest:${ip}`;
  const max = byokKey ? config.byokRateLimitPerHour : config.rateLimitPerHour;
  const decision = lim.take(bucket, max);
  if (!decision.ok) {
    const minutes = Math.ceil(decision.retryAfterSec / 60);
    const message = byokKey
      ? `Limit reached: ${max} audits per hour per IP, even with your own key. Try again in ${minutes} min.`
      : `Guest limit reached: ${max} audits per hour per IP on the server's AI keys. Add your own Gemini or OpenAI key (sent per request, never stored) or try again in ${minutes} min.`;
    return apiError(
      429,
      "rate_limited",
      message,
      { retryAfterSec: decision.retryAfterSec, limit: max, byokAvailable: !byokKey },
      { "Retry-After": String(decision.retryAfterSec), ...rateLimitHeaders(decision) }
    );
  }

  const { runs, queue } = registry();
  if (!queue.hasRoom()) {
    lim.refund(bucket);
    return apiError(
      503,
      "sandboxes_busy",
      `All sandboxes are busy (${queue.active} running, ${queue.queued} waiting). Try again in a minute.`,
      { active: queue.active, queued: queue.queued },
      { "Retry-After": "30" }
    );
  }

  sweepRuns();
  let id = newId();
  while (runs.has(id)) id = newId();
  const preset = matchPreset(request);
  const run = new AuditRun(id, auditTitle(request), preset?.id);
  runs.set(id, run);
  queue.enqueue(run, () => executeAudit(run, request, byokKey));

  const hasServerKey = !!(config.llm.googleApiKey || config.llm.openaiApiKey);
  const llmSource = config.llm.mode === "off" ? "deterministic" : byokProvider ? "byok" : hasServerKey ? "server" : "deterministic";
  return Response.json(
    {
      auditId: id,
      status: run.status,
      queuePosition: run.status === "queued" ? queue.queued : 0,
      title: run.title,
      presetId: preset?.id ?? null,
      llm: { source: llmSource, provider: llmSource === "byok" ? byokProvider : null },
      streamUrl: `/api/audits/${id}/stream`,
      statusUrl: `/api/audits/${id}`,
      reportUrl: `/reports/${id}`,
    },
    { status: 202, headers: { "Cache-Control": "no-store", ...rateLimitHeaders(decision) } }
  );
}
