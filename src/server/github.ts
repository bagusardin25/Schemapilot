import { config } from "./config";

/**
 * Reads public files from GitHub. API calls go to api.github.com and count against its limit (60
 * an hour per server without GITHUB_TOKEN); file contents come from raw.githubusercontent.com.
 * Only those two hosts are ever contacted, with every part of the address checked first.
 */

export class GitHubImportError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "GitHubImportError";
  }
}

const SHA = /^[0-9a-f]{40}$/;
const FULL_NAME = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;

const API = "https://api.github.com";
const RAW = "https://raw.githubusercontent.com";
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_API_JSON_BYTES = 10 * 1024 * 1024;

function apiHeaders(): Record<string, string> {
  const h: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "Trespass",
  };
  if (config.githubToken) h.Authorization = `Bearer ${config.githubToken}`;
  return h;
}

async function readBoundedText(res: Response, maxBytes: number): Promise<{ text: string; truncated: boolean }> {
  const declared = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    return { text: "", truncated: true };
  }
  if (!res.body) return { text: "", truncated: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      truncated = true;
      await reader.cancel().catch(() => undefined);
      break;
    }
    chunks.push(value);
  }
  return { text: new TextDecoder().decode(Buffer.concat(chunks)), truncated };
}

export async function ghJson<T>(path: string): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API}${path}`, { headers: apiHeaders(), signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), cache: "no-store" });
  } catch (e) {
    const timeout = (e as Error)?.name === "TimeoutError";
    throw new GitHubImportError(502, "github_unreachable", timeout ? "GitHub did not answer within 10 s. Try again, or paste the SQL directly." : "Could not reach GitHub. Try again, or paste the SQL directly.");
  }
  if (res.ok) {
    const { text, truncated } = await readBoundedText(res, MAX_API_JSON_BYTES);
    if (truncated) throw new GitHubImportError(502, "github_error", "GitHub returned a response larger than the 10 MB safety limit.");
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new GitHubImportError(502, "github_error", "GitHub returned malformed JSON.");
    }
  }

  const remaining = res.headers.get("x-ratelimit-remaining");
  if ((res.status === 403 || res.status === 429) && (remaining === "0" || res.headers.has("retry-after"))) {
    const reset = Number(res.headers.get("x-ratelimit-reset"));
    const retryAfter = Number(res.headers.get("retry-after"));
    const sec = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : Number.isFinite(reset) && reset > 0 ? Math.max(1, Math.ceil(reset - Date.now() / 1000)) : 600;
    throw new GitHubImportError(503, "github_rate_limited", `GitHub's API limit for this server is used up (resets in ~${Math.ceil(sec / 60)} min). Paste the SQL directly${config.githubToken ? "" : ", or set GITHUB_TOKEN on the server for 5,000 requests/hour"}.`);
  }
  if (res.status === 404) throw new GitHubImportError(404, "not_found", "GitHub has nothing public at that address.");
  if (res.status === 401) throw new GitHubImportError(502, "github_auth_failed", "The server's GITHUB_TOKEN was rejected by GitHub.");
  if (res.status === 403) throw new GitHubImportError(403, "github_forbidden", "GitHub refused access to this repository. It may be private or restricted.");
  throw new GitHubImportError(502, "github_error", `GitHub answered HTTP ${res.status}.`);
}

/** File content from raw.githubusercontent.com, read with a byte cap. Null when missing. */
export async function rawFile(fullName: string, sha: string, path: string, maxBytes: number): Promise<{ text: string; truncated: boolean } | null> {
  if (!FULL_NAME.test(fullName) || !SHA.test(sha)) return null;
  const segments = path.split("/");
  if (segments.some((s) => !s || s === "." || s === "..")) return null;
  const url = `${RAW}/${fullName}/${sha}/${segments.map(encodeURIComponent).join("/")}`;
  let res: Response;
  try {
    res = await fetch(url, { headers: { "User-Agent": "Trespass" }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), cache: "no-store", redirect: "error" });
  } catch {
    throw new GitHubImportError(502, "github_unreachable", `Could not download ${path} from GitHub.`);
  }
  if (res.status === 404) return null;
  if (!res.ok || !res.body) throw new GitHubImportError(502, "github_error", `Downloading ${path} failed (HTTP ${res.status}).`);
  return readBoundedText(res, maxBytes);
}

export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return out;
}

/** Inline down-section dividers used by Goose (`-- +goose Down`) and dbmate (`-- migrate:down`). */
const INLINE_DOWN_MARKER = /^[ \t]*--[ \t]*(?:\+goose[ \t]+Down|migrate:down)\b.*$/im;

/** Strips Goose / dbmate inline down-migration sections so only the forward SQL is replayed. */
export function stripDownSection(sql: string): string {
  const m = INLINE_DOWN_MARKER.exec(sql);
  return m ? sql.slice(0, m.index).trimEnd() : sql;
}

/** Natural path order so V2__ sorts before V10__ and 002_ before 010_. */
export function comparePaths(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
}
