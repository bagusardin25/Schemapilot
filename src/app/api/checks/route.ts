import { randomBytes } from "node:crypto";
import { z } from "zod";
import { MAX_PASTE_BYTES, type ActivityNote, type CheckReport, type CheckSource, type CheckStreamEvent } from "@/lib/checks";
import { sampleById } from "@/lib/samples";
import { EmptyProjectError, runAccessCheck } from "@/server/access/check";
import { toCheckReport } from "@/server/access/report";
import { importProject, parseRepoUrl } from "@/server/access/source";
import type { ProjectFile } from "@/server/access/types";
import { config } from "@/server/config";
import { GitHubImportError } from "@/server/github";
import { apiError, clientIp, rateLimitHeaders, readJson } from "@/server/http";
import { createLlmContext, redact } from "@/server/llm/providers";
import { registry, type Queued } from "@/server/orchestrator/registry";
import { limiter } from "@/server/rate-limit";
import { openEventStream, SSE_HEADERS } from "@/server/sse";

/** Seconds. The request stays open for the whole check (Vercel Hobby allows up to 300). */
export const maxDuration = 300;

const Body = z
  .object({
    repo: z.string().trim().min(1).max(300).optional(),
    sample: z.string().trim().min(1).max(60).optional(),
    sql: z.string().optional(),
    signup: z.enum(["open", "closed"]).optional(),
    answers: z.record(z.string().max(200), z.enum(["close", "keep"])).optional(),
  })
  .refine((b) => [b.repo, b.sample, b.sql?.trim()].filter(Boolean).length === 1, { message: "Send exactly one of repo, sample or sql." });

interface Loaded {
  title: string;
  source: CheckSource;
  files: ProjectFile[];
}

async function load(input: z.infer<typeof Body>): Promise<Loaded> {
  if (input.repo) {
    const p = await importProject(input.repo);
    return { title: p.repo, source: { kind: "repo", repo: p.repo, sha: p.sha, folder: p.folder, files: p.files.length, warnings: p.warnings }, files: p.files };
  }
  if (input.sample) {
    const s = sampleById(input.sample)!;
    return { title: s.title, source: { kind: "sample", sample: s.id, files: s.files.length }, files: s.files };
  }
  return { title: "Pasted SQL", source: { kind: "paste", files: 1 }, files: [{ path: "pasted.sql", sql: input.sql! }] };
}

/**
 * POST /api/checks: rebuilds a Supabase project in a throwaway database, breaks in, writes the
 * fix and proves it. Body: exactly one of `repo` (a public GitHub URL), `sample` or `sql`, plus
 * what the developer knows: `signup` ("open" | "closed") and `answers`, which says about open
 * doors of an earlier run whether to "close" or "keep" them, for example {"notes:leak": "close"}.
 *
 * The response is the check itself, as server-sent events that end with `done` (which carries
 * the report) or `error`. Closing the connection cancels it. The report describes somebody's
 * open doors, so the server never stores it and gives it no address: only this response has it.
 */
export async function POST(req: Request) {
  const body = await readJson(req, MAX_PASTE_BYTES * 2 + 8192);
  if (!body.ok) return body.response;
  const parsed = Body.safeParse(body.value);
  if (!parsed.success) return apiError(400, "invalid_request", parsed.error.issues[0]?.message ?? "Invalid request.");
  const input = parsed.data;
  if (input.repo && !parseRepoUrl(input.repo)) return apiError(400, "invalid_repo_url", "That does not look like a GitHub repository. Use a link like https://github.com/owner/repo.");
  if (input.sample && !sampleById(input.sample)) return apiError(404, "unknown_sample", "There is no example with that name.");
  if (input.sql && Buffer.byteLength(input.sql, "utf8") > MAX_PASTE_BYTES) return apiError(413, "input_too_large", `The SQL is larger than ${MAX_PASTE_BYTES / 1_000_000} MB.`);

  const ip = clientIp(req);
  const checks = limiter("checks");
  const decision = checks.take(ip, config.checksPerHour);
  if (!decision.ok) {
    return apiError(429, "rate_limited", `Limit reached: ${config.checksPerHour} checks per hour. Try again in ${Math.ceil(decision.retryAfterSec / 60)} min.`, { retryAfterSec: decision.retryAfterSec }, { "Retry-After": String(decision.retryAfterSec), ...rateLimitHeaders(decision) });
  }
  const { queue } = registry();
  if (!queue.hasRoom()) {
    checks.refund(ip);
    return apiError(503, "sandboxes_busy", "Every sandbox is busy right now. Try again in a minute.", {}, { "Retry-After": "30" });
  }

  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(new Error(`The check took longer than ${Math.round(config.auditTimeoutMs / 1000)} seconds and was stopped.`)), config.auditTimeoutMs);
  timer.unref?.();
  const { stream, send, close } = openEventStream<CheckStreamEvent>(req.signal, () => abort.abort(new Error("The client disconnected.")));

  let llm = createLlmContext({ signal: abort.signal });
  let aiNote: string | undefined;
  if (!llm.enabled) aiNote = "No AI model is configured here, so the rule engine does the work.";
  else if (!limiter("checks-ai").take(ip, config.rateLimitPerHour).ok) {
    llm = { ...llm, enabled: false, providers: [] };
    aiNote = `The AI models are limited to ${config.rateLimitPerHour} checks per hour, so the rule engine takes this one.`;
  }

  const id = randomBytes(9).toString("base64url");
  const finish = () => {
    clearTimeout(timer);
    close();
  };
  const fail = (e: unknown) => {
    const error = abort.signal.aborted && abort.signal.reason instanceof Error ? abort.signal.reason : (e as Error);
    if (e instanceof GitHubImportError || e instanceof EmptyProjectError) {
      send({ type: "error", code: e instanceof GitHubImportError ? e.code : "no_tables", message: e.message });
    } else {
      console.error(`[checks] ${id}: ${redact(error?.stack ?? String(error))}`);
      send({ type: "error", code: abort.signal.aborted ? "stopped" : "check_failed", message: abort.signal.aborted ? error.message : `The check stopped unexpectedly: ${redact(error?.message ?? "unknown error").slice(0, 300)}` });
    }
  };

  void (async () => {
    let loaded: Loaded;
    try {
      const title = input.repo ? parseRepoUrl(input.repo)! : null;
      send({ type: "accepted", id, title: title ? `${title.owner}/${title.repo}` : input.sample ? sampleById(input.sample)!.title : "Pasted SQL", ai: llm.enabled, aiNote });
      send({ type: "stage", stage: "read" });
      loaded = await load(input);
      send({ type: "source", source: loaded.source });
    } catch (e) {
      fail(e);
      return finish();
    }
    const activity: ActivityNote[] = [];
    const waiting: Queued = { emit: send };
    abort.signal.addEventListener("abort", () => {
      // Still waiting for a sandbox: nobody else will end this stream.
      if (queue.drop(waiting)) {
        fail(abort.signal.reason);
        finish();
      }
    });
    if (abort.signal.aborted) return finish();
    queue.enqueue(waiting, async () => {
      try {
        const report = await runAccessCheck(loaded.files, llm, {
          openSignup: input.signup ? input.signup === "open" : undefined,
          answers: input.answers,
          signal: abort.signal,
          onEvent: (e) => {
            if (e.type === "note") {
              const { type: _, ...note } = e;
              activity.push(note);
            }
            if (e.type !== "stage" || e.stage !== "done") send(e);
          },
        });
        const full: CheckReport = toCheckReport(report, { id, title: loaded.title, source: loaded.source, activity, signup: input.signup, answers: input.answers });
        send({ type: "done", report: full });
      } catch (e) {
        fail(e);
      } finally {
        finish();
      }
    });
  })();

  return new Response(stream, { headers: { ...SSE_HEADERS, ...rateLimitHeaders(decision) } });
}
