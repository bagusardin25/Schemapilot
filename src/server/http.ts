import { config } from "./config";

/**
 * Small helpers shared by the route handlers: JSON errors with a stable shape, client IP
 * resolution behind the platform proxy, and a body reader with a hard size cap.
 */

export interface ApiErrorBody {
  error: { code: string; message: string } & Record<string, unknown>;
}

export function apiError(status: number, code: string, message: string, extra: Record<string, unknown> = {}, headers?: HeadersInit): Response {
  const body: ApiErrorBody = { error: { code, message, ...extra } };
  return Response.json(body, { status, headers: { "Cache-Control": "no-store", ...headersToObject(headers) } });
}

function headersToObject(h?: HeadersInit): Record<string, string> {
  if (!h) return {};
  return Object.fromEntries(new Headers(h).entries());
}

/**
 * The client address used for rate limiting. Behind a reverse proxy the right-most
 * `x-forwarded-for` entries were appended by the proxies we trust; the entry just left of them
 * is the address that connected to the outermost proxy and cannot be spoofed by the client.
 * `SP_TRUSTED_PROXY_HOPS` (default 1: Railway/Render's edge) sets how many to skip, and
 * `SP_CLIENT_IP_HEADER` names a header the platform overwrites with the client address instead.
 */
export function clientIp(req: Request): string {
  if (config.http.clientIpHeader) {
    const v = req.headers.get(config.http.clientIpHeader)?.trim();
    if (v) return v.slice(0, 64);
  }
  // On Vercel, x-vercel-forwarded-for / x-real-ip are set by Vercel's edge and cannot be
  // spoofed by clients, whereas a generic x-forwarded-for can carry client-supplied hops.
  if (process.env.VERCEL) {
    const vff = req.headers.get("x-vercel-forwarded-for");
    if (vff) {
      const first = vff.split(",")[0]?.trim();
      if (first) return first.slice(0, 64);
    }
    const real = req.headers.get("x-real-ip")?.trim();
    if (real) return real.slice(0, 64);
  }
  const xff = req.headers.get("x-forwarded-for");
  if (xff) {
    const hops = xff
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const idx = Math.max(0, hops.length - config.http.trustedProxyHops);
    if (hops[idx]) return hops[idx].slice(0, 64);
  }
  return req.headers.get("x-real-ip")?.trim().slice(0, 64) || "local";
}

export class BodyTooLargeError extends Error {
  constructor(readonly limit: number) {
    super(`Request body exceeds ${Math.round(limit / 1000)} KB.`);
    this.name = "BodyTooLargeError";
  }
}

/** Reads a request body as text, refusing to buffer more than `limit` bytes. */
export async function readBodyText(req: Request, limit: number): Promise<string> {
  const declared = Number(req.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > limit) throw new BodyTooLargeError(limit);
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => undefined);
      throw new BodyTooLargeError(limit);
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** Parses a JSON body under a size cap; returns a ready error Response on failure. */
export async function readJson(req: Request, limit: number): Promise<{ ok: true; value: unknown } | { ok: false; response: Response }> {
  const ct = req.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (ct && ct !== "application/json" && !ct.endsWith("+json")) {
    return { ok: false, response: apiError(415, "unsupported_media_type", "Expected Content-Type: application/json.") };
  }
  let text: string;
  try {
    text = await readBodyText(req, limit);
  } catch (e) {
    if (e instanceof BodyTooLargeError) return { ok: false, response: apiError(413, "payload_too_large", e.message) };
    return { ok: false, response: apiError(400, "bad_request", "Could not read the request body.") };
  }
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, response: apiError(400, "invalid_json", "The request body is not valid JSON.") };
  }
}

export function rateLimitHeaders(r: { limit: number; remaining: number; resetAt: number }): Record<string, string> {
  return {
    "X-RateLimit-Limit": String(r.limit),
    "X-RateLimit-Remaining": String(Math.max(0, r.remaining)),
    "X-RateLimit-Reset": String(Math.ceil(r.resetAt / 1000)),
  };
}
