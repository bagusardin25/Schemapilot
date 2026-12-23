import { createHash, randomBytes } from "node:crypto";
import { AuditRequestSchema } from "@/lib/types";
import { config } from "@/server/config";
import { apiError, clientIp, rateLimitHeaders, readJson } from "@/server/http";
import { configuredProviders, detectByokProvider } from "@/server/llm/providers";
import { auditTitle, cancelAudit, executeAudit, matchPreset, type AuditRequest } from "@/server/orchestrator/pipeline";
import { registry, sweepRuns } from "@/server/orchestrator/registry";
import { AuditRun } from "@/server/orchestrator/run";
import { limiter } from "@/server/rate-limit";
import { SSE_HEADERS, runEventStream, sseNamed } from "@/server/sse";
import { SqlParseError, splitStatements } from "@/server/sql/parser";
import { parseWorkload } from "@/server/sql/workload";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** Seconds. The stream form keeps the request open for the whole audit (Vercel Hobby allows up to 300). */
export const maxDuration = 300;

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
      // The workload is optional (lock-safety audit); the schema and the migration are not.
      if (!stmts.length && field !== "workloadSql") return apiError(400, "invalid_sql", `${FIELDS[field]} contains no SQL statements.`, { field });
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
 * Short-lived hashes (never raw keys) of BYOK keys whose provider rejected them with 401/403.
 * Stops a bogus key from unlocking the higher BYOK sandbox ceiling on repeat requests.
 */
const REJECTED_BYOK_TTL_MS = 15 * 60_000;
const gByok = globalThis as unknown as { __schemapilotRejectedByok?: Map<string, number> };
const rejectedByok = (gByok.__schemapilotRejectedByok ??= new Map<string, number>());

function hashKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

function isRejectedByok(key: string): boolean {
  const h = hashKey(key);
  const until = rejectedByok.get(h);
  if (!until) return false;
  if (until <= Date.now()) {
    rejectedByok.delete(h);
    return false;
  }
  return true;
}

function markRejectedByok(key: string): void {
  const now = Date.now();
  for (const [k, until] of rejectedByok) if (until <= now) rejectedByok.delete(k);
  while (rejectedByok.size >= 1000) rejectedByok.delete(rejectedByok.keys().next().value!);
  rejectedByok.set(hashKey(key), now + REJECTED_BYOK_TTL_MS);
}

/** The stream form is asked for with `Accept: text/event-stream` or `?stream=1`. */
function wantsStream(req: Request): boolean {
  return (req.headers.get("accept") ?? "").includes("text/event-stream") || new URL(req.url).searchParams.get("stream") === "1";
}

/**
 * POST /api/audits — validates the request, applies the per-IP limit (guest, or the looser BYOK
 * ceiling when `x-byok-key` carries a Gemini, OpenAI, Anthropic or DeepSeek key) and queues the closed loop. Two forms:
 *
 * - Stream (`Accept: text/event-stream` or `?stream=1`): the response itself is the SSE stream
 *   of the run, from an `event: accepted` frame to `audit_completed` (which carries the full
 *   report) or `audit_error`. Closing the connection cancels the audit. The audit and its
 *   stream always share one request, so this works on serverless hosts.
 * - Plain: returns `{ auditId }` with HTTP 202 at once; progress streams from
 *   /api/audits/[id]/stream (single long-running server only).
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
    writeBudgetPct: input.writeBudgetPct,
  };

  const byokKey = req.headers.get("x-byok-key")?.trim() || null;
  // OpenAI and DeepSeek keys both start with "sk-", so the client names the provider.
  const byokHint = req.headers.get("x-byok-provider")?.trim() || null;
  const byokProvider = byokKey ? detectByokProvider(byokKey, byokHint) : null;
  if (byokKey && !byokProvider) {
    return apiError(
      400,
      "invalid_byok_key",
      "The x-byok-key header does not look like a Google Gemini (AIza… or AQ.…), OpenAI (sk-…), Anthropic (sk-ant-…) or DeepSeek (sk-…) API key for the provider named in x-byok-provider."
    );
  }
  if (byokKey && isRejectedByok(byokKey)) {
    return apiError(
      401,
      "invalid_byok_key",
      "That API key was rejected by its provider. Check the key or clear it to use the guest sandbox."
    );
  }

  const ip = clientIp(req);
  // Guard WASM SQL parsing against floods before running precheckSql.
  const parseLim = limiter("audits-parse");
  const parseDecision = parseLim.take(ip, Math.max(120, config.byokRateLimitPerHour * 2));
  if (!parseDecision.ok) {
    return apiError(
      429,
      "rate_limited",
      "Too many audit requests from this IP. Try again in a few minutes.",
      { retryAfterSec: parseDecision.retryAfterSec },
      { "Retry-After": String(parseDecision.retryAfterSec), ...rateLimitHeaders(parseDecision) }
    );
  }

  const lim = limiter("audits");
  const bucket = byokKey ? `byok:${ip}` : `guest:${ip}`;
  const max = byokKey ? config.byokRateLimitPerHour : config.rateLimitPerHour;
  const decision = lim.take(bucket, max);
  if (!decision.ok) {
    const minutes = Math.ceil(decision.retryAfterSec / 60);
    const message = byokKey
      ? `Limit reached: ${max} audits per hour per IP, even with your own key. Try again in ${minutes} min.`
      : `Guest limit reached: ${max} audits per hour per IP on the server's AI keys. Add your own Gemini, OpenAI, Anthropic or DeepSeek key (sent per request, never stored) or try again in ${minutes} min.`;
    return apiError(
      429,
      "rate_limited",
      message,
      { retryAfterSec: decision.retryAfterSec, limit: max, byokAvailable: !byokKey },
      { "Retry-After": String(decision.retryAfterSec), ...rateLimitHeaders(decision) }
    );
  }

  const sqlProblem = await precheckSql(request);
  if (sqlProblem) {
    // Refund the audit slot so a SQL typo does not spend the caller's hourly audit quota.
    lim.refund(bucket);
    return sqlProblem;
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
  const onByokAuthFailed = byokKey ? () => markRejectedByok(byokKey) : undefined;
  queue.enqueue(run, () => executeAudit(run, request, byokKey, { byokProvider, onByokAuthFailed }));

  const hasServerKey = configuredProviders().length > 0;
  const llmSource = config.llm.mode === "off" ? "deterministic" : byokProvider ? "byok" : hasServerKey ? "server" : "deterministic";
  const accepted = {
    auditId: id,
    status: run.status,
    queuePosition: run.status === "queued" ? queue.queued : 0,
    title: run.title,
    presetId: preset?.id ?? null,
    llm: { source: llmSource, provider: llmSource === "byok" ? byokProvider : null },
    streamUrl: `/api/audits/${id}/stream`,
    statusUrl: `/api/audits/${id}`,
    reportUrl: `/reports/${id}`,
  };
  if (!wantsStream(req)) {
    return Response.json(accepted, { status: 202, headers: { "Cache-Control": "no-store", ...rateLimitHeaders(decision) } });
  }

  /** Ends the run whether it is still waiting for a sandbox or already running. */
  const stop = (reason: string) => {
    if (run.finished) return;
    if (queue.drop(run)) {
      // Never started: nothing else will emit its terminal event.
      run.error = `${reason} before it started`;
      run.emit({ type: "audit_error", message: `Audit stopped: ${reason} before it started.`, recoverable: true });
      run.finish("cancelled");
    } else {
      cancelAudit(run, reason);
    }
  };
  let budget: ReturnType<typeof setTimeout> | null = null;
  if (config.streamBudgetMs > 0) {
    budget = setTimeout(() => stop(`the request reached its ${Math.round(config.streamBudgetMs / 1000)} s limit`), config.streamBudgetMs);
    budget.unref?.();
  }

  const stream = runEventStream(run, {
    afterSeq: 0,
    signal: req.signal,
    prelude: sseNamed("accepted", accepted),
    decorate: (e) => (e.type === "audit_completed" && run.report ? { ...e, report: run.report } : e),
    onAbandon: () => stop("the client disconnected"),
    onClose: () => {
      if (budget) clearTimeout(budget);
    },
  });
  return new Response(stream, { headers: { ...SSE_HEADERS, ...rateLimitHeaders(decision) } });
}
