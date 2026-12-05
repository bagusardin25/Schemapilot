import { z } from "zod";
import { config } from "@/server/config";
import { GitHubImportError, importPullRequest } from "@/server/github";
import { apiError, clientIp, rateLimitHeaders, readJson } from "@/server/http";
import { limiter } from "@/server/rate-limit";

export const runtime = "nodejs";

const Body = z.object({ prUrl: z.string().trim().min(1, "prUrl is required").max(500) });

/** POST /api/github/pr-diff — `{ prUrl }` → the PR's SQL split into schema / migration / workload. */
export async function POST(req: Request) {
  const body = await readJson(req, 4096);
  if (!body.ok) return body.response;
  const parsed = Body.safeParse(body.value);
  if (!parsed.success) return apiError(400, "invalid_request", parsed.error.issues[0]?.message ?? "Expected { prUrl }.");

  const ip = clientIp(req);
  const lim = limiter("pr-import");
  const decision = lim.take(`ip:${ip}`, config.prImportRateLimitPerHour);
  if (!decision.ok) {
    return apiError(
      429,
      "rate_limited",
      `PR import limit reached (${decision.limit} per hour). Try again in ${Math.ceil(decision.retryAfterSec / 60)} min, or paste the SQL directly.`,
      { retryAfterSec: decision.retryAfterSec },
      { "Retry-After": String(decision.retryAfterSec), ...rateLimitHeaders(decision) }
    );
  }

  try {
    const result = await importPullRequest(parsed.data.prUrl);
    return Response.json(result, { headers: { "Cache-Control": "no-store", ...rateLimitHeaders(decision) } });
  } catch (e) {
    if (e instanceof GitHubImportError) {
      if (e.status === 400) lim.refund(`ip:${ip}`);
      const headers: Record<string, string> = rateLimitHeaders(decision);
      if (e.retryAfterSec) headers["Retry-After"] = String(e.retryAfterSec);
      return apiError(e.status, e.code, e.message, e.retryAfterSec ? { retryAfterSec: e.retryAfterSec } : {}, headers);
    }
    console.error("[schemapilot] PR import failed:", (e as Error)?.message ?? e);
    return apiError(500, "internal_error", "The PR import failed unexpectedly.");
  }
}
