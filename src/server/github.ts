import { PRESET_SCENARIOS } from "@/lib/presets";
import { config } from "./config";

/**
 * Imports the SQL of a public GitHub pull request (PRD §8, POST /api/github/pr-diff).
 *
 * - Migration: the `.sql` files the PR adds or changes (head revision), down migrations skipped.
 * - Schema (state before the PR), first match wins: a schema snapshot the PR modifies (its base
 *   revision) → a schema.sql / structure.sql in the repository at the PR's base → the earlier up
 *   migrations in the same migrations folder, replayed in path order.
 * - Workload: `.sql` files under queries/ or named *workload* / *queries* in the PR.
 *
 * REST calls (pull, files, tree) go to api.github.com and count against its rate limit
 * (60/h per server without GITHUB_TOKEN); file contents come from raw.githubusercontent.com.
 * Only those two hosts are ever contacted, with owner/repo/sha/path validated first.
 */

export type PrFileRole = "migration" | "schema" | "workload" | "ignored";

export interface PrDiffFile {
  path: string;
  status: string;
  role: PrFileRole;
  bytes?: number;
  note?: string;
}

export interface PrDiffResult {
  source: "github" | "sample";
  prUrl: string;
  presetId?: string;
  pr: {
    repo: string;
    number: number;
    title: string;
    state: string;
    merged: boolean;
    htmlUrl: string;
    headSha?: string;
    baseSha?: string;
  };
  schemaSql: string;
  migrationSql: string;
  workloadSql: string;
  schemaSource: "pr_file" | "repo_snapshot" | "migration_history" | "preset" | "none";
  files: PrDiffFile[];
  warnings: string[];
  fetchedAt: string;
}

export class GitHubImportError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryAfterSec?: number
  ) {
    super(message);
    this.name = "GitHubImportError";
  }
}

const PR_URL = /^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})\/pull\/(\d{1,7})(?:[/?#].*)?$/;
const SHA = /^[0-9a-f]{40}$/;
const FULL_NAME = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;

export function parsePrUrl(input: string): { owner: string; repo: string; number: number } | null {
  const m = PR_URL.exec(input.trim());
  if (!m) return null;
  const repo = m[2].replace(/\.git$/i, "");
  if (!repo || repo === "." || repo === "..") return null;
  return { owner: m[1], repo, number: Number(m[3]) };
}

const normUrl = (u: string) => u.trim().toLowerCase().replace(/\/(files|commits|checks)\/?$/, "").replace(/\/+$/, "");

/** The bundled preset a sample PR URL stands for (those repositories are fictional). */
export function samplePrPreset(url: string) {
  const n = normUrl(url);
  return PRESET_SCENARIOS.find((p) => normUrl(p.samplePrUrl) === n);
}

// ---------------------------------------------------------------------------------------------
// HTTP

const API = "https://api.github.com";
const RAW = "https://raw.githubusercontent.com";
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_API_JSON_BYTES = 10 * 1024 * 1024;

function apiHeaders(): Record<string, string> {
  const h: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "SchemaPilot-PR-Import",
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
    throw new GitHubImportError(
      503,
      "github_rate_limited",
      `GitHub's API limit for this server is used up (resets in ~${Math.ceil(sec / 60)} min). Paste the SQL directly${config.githubToken ? "" : ", or set GITHUB_TOKEN on the server for 5,000 requests/hour"}.`,
      sec
    );
  }
  if (res.status === 404) throw new GitHubImportError(404, "pr_not_found", "Pull request not found. Only public repositories can be imported — check the URL.");
  if (res.status === 401) throw new GitHubImportError(502, "github_auth_failed", "The server's GITHUB_TOKEN was rejected by GitHub.");
  if (res.status === 403) throw new GitHubImportError(403, "github_forbidden", "GitHub refused access to this pull request (private or restricted repository).");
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
    res = await fetch(url, { headers: { "User-Agent": "SchemaPilot-PR-Import" }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), cache: "no-store", redirect: "error" });
  } catch {
    throw new GitHubImportError(502, "github_unreachable", `Could not download ${path} from GitHub.`);
  }
  if (res.status === 404) return null;
  if (!res.ok || !res.body) throw new GitHubImportError(502, "github_error", `Downloading ${path} failed (HTTP ${res.status}).`);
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

// ---------------------------------------------------------------------------------------------
// Classification

const DOWN_MIGRATION =
  /(?:^|\/)(?:down\.sql|[^/]*[._-]down\.sql|[^/]*rollback[^/]*\.sql|U\d+(?:[._-]\d+)*__[^/]*\.sql)$|(?:^|\/)revert\/[^/]+\.sql$/i;
const SEED_FILE = /(?:^|\/)seeds?\/[^/]+\.sql$|(?:^|\/)[^/]*[._-]?seeds?\.sql$/i;
const SCHEMA_SNAPSHOT = /(?:^|\/)(?:schema|structure|db[_-]schema|schema[_-]dump|dump)\.sql$/i;
const WORKLOAD = /(?:^|\/)(?:queries|workloads?|benchmarks?)\/[^/]+\.sql$|(?:^|\/)[^/]*(?:workload|hot[_-]?queries|queries)[^/]*\.sql$/i;
/** Inline down-section dividers used by Goose (`-- +goose Down`) and dbmate (`-- migrate:down`). */
const INLINE_DOWN_MARKER = /^[ \t]*--[ \t]*(?:\+goose[ \t]+Down|migrate:down)\b.*$/im;

export function roleOf(path: string): PrFileRole {
  if (!/\.sql$/i.test(path)) return "ignored";
  if (DOWN_MIGRATION.test(path)) return "ignored";
  if (SEED_FILE.test(path)) return "ignored";
  if (WORKLOAD.test(path)) return "workload";
  if (SCHEMA_SNAPSHOT.test(path)) return "schema";
  return "migration";
}

/** Strips Goose / dbmate inline down-migration sections so only the forward SQL is audited. */
export function stripDownSection(sql: string): string {
  const m = INLINE_DOWN_MARKER.exec(sql);
  return m ? sql.slice(0, m.index).trimEnd() : sql;
}

/** Natural path order so V2__ sorts before V10__ and 002_ before 010_. */
export function comparePaths(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
}

function ignoredNote(path: string): string | undefined {
  if (/\.sql$/i.test(path) && DOWN_MIGRATION.test(path)) return "down/rollback migration — not part of the forward change";
  if (/\.sql$/i.test(path) && SEED_FILE.test(path)) return "seed data file — skipped (SchemaPilot seeds realistic synthetic data)";
  if (/\.prisma$/i.test(path)) return "Prisma schema is not SQL — the migration.sql files Prisma generates are imported instead";
  if (/(?:^|\/)drizzle\/meta\//i.test(path) || /drizzle.*\.json$/i.test(path)) return "Drizzle metadata — the generated .sql files are imported instead";
  if (/schema\.(?:ts|js)$/i.test(path)) return "ORM schema source is not SQL — import its generated migration .sql instead";
  return undefined;
}

/** The folder whose files form the migration history ("prisma/migrations" for prisma/migrations/<ts>/migration.sql). */
function migrationRoot(path: string): string {
  const parts = path.split("/");
  const base = parts[parts.length - 1].toLowerCase();
  if ((base === "migration.sql" || base === "up.sql") && parts.length >= 3) return parts.slice(0, -2).join("/");
  return parts.slice(0, -1).join("/");
}

const parentOf = (p: string) => p.split("/").slice(0, -1).join("/");

function concatFiles(files: { path: string; text: string }[]): string {
  return files.map((f) => `-- ▸ ${f.path}\n${f.text.trim()}\n`).join("\n");
}

// ---------------------------------------------------------------------------------------------
// Import

interface GhPull {
  title: string;
  state: string;
  merged: boolean;
  html_url: string;
  changed_files: number;
  head: { sha: string; repo: { full_name: string; private?: boolean } | null };
  base: { sha: string; repo: { full_name: string; private?: boolean } };
}

interface GhFile {
  filename: string;
  status: string;
  previous_filename?: string;
}

interface GhTree {
  truncated: boolean;
  tree: { path: string; type: string; size?: number }[];
}

const MAX_PR_FILES = 300;
const MAX_HISTORY_FILES = 80;

const g = globalThis as unknown as { __schemapilotPrCache?: Map<string, { at: number; result: PrDiffResult }> };
const CACHE_TTL_MS = 5 * 60_000;

export async function importPullRequest(prUrl: string): Promise<PrDiffResult> {
  const sample = samplePrPreset(prUrl);
  if (sample) {
    const ref = parsePrUrl(sample.samplePrUrl);
    return {
      source: "sample",
      prUrl,
      presetId: sample.id,
      pr: { repo: ref ? `${ref.owner}/${ref.repo}` : "sample", number: ref?.number ?? 0, title: sample.title, state: "sample", merged: false, htmlUrl: sample.samplePrUrl },
      schemaSql: sample.schemaSql,
      migrationSql: sample.migrationSql,
      workloadSql: sample.workloadSql,
      schemaSource: "preset",
      files: [],
      warnings: ["Bundled sample: this URL is a fixture for a built-in preset (the repository is fictional), so nothing was fetched from GitHub."],
      fetchedAt: new Date().toISOString(),
    };
  }

  const ref = parsePrUrl(prUrl);
  if (!ref) throw new GitHubImportError(400, "invalid_pr_url", "Expected a pull request URL like https://github.com/owner/repo/pull/123.");
  const key = `${ref.owner}/${ref.repo}#${ref.number}`.toLowerCase();
  g.__schemapilotPrCache ??= new Map();
  const cache = g.__schemapilotPrCache;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return { ...hit.result, prUrl };

  const result = await fetchFromGitHub(ref, prUrl);
  cache.set(key, { at: Date.now(), result });
  while (cache.size > 100) cache.delete(cache.keys().next().value!);
  return result;
}

async function fetchFromGitHub(ref: { owner: string; repo: string; number: number }, prUrl: string): Promise<PrDiffResult> {
  const base = `/repos/${ref.owner}/${ref.repo}`;
  const pull = await ghJson<GhPull>(`${base}/pulls/${ref.number}`);
  const headSha = pull.head?.sha;
  const baseSha = pull.base?.sha;
  if (!SHA.test(headSha ?? "") || !SHA.test(baseSha ?? "")) throw new GitHubImportError(502, "github_error", "GitHub returned a pull request without commit ids.");
  // The server's token may be able to read repositories a visitor cannot. Import is for public
  // pull requests only, whatever the token could reach.
  if (pull.base?.repo?.private || pull.head?.repo?.private) {
    throw new GitHubImportError(403, "github_forbidden", "This pull request belongs to a private repository. PR import reads public repositories only; paste the SQL directly instead.");
  }
  const baseRepo = pull.base.repo.full_name;
  const headRepo = pull.head.repo?.full_name ?? baseRepo; // a deleted fork keeps its commits reachable from the base repo
  const warnings: string[] = [];

  const ghFiles: GhFile[] = [];
  for (let page = 1; page <= MAX_PR_FILES / 100; page++) {
    const batch = await ghJson<GhFile[]>(`${base}/pulls/${ref.number}/files?per_page=100&page=${page}`);
    ghFiles.push(...batch);
    if (batch.length < 100) break;
  }
  if (pull.changed_files > ghFiles.length) warnings.push(`The PR changes ${pull.changed_files} files; only the first ${ghFiles.length} were scanned.`);

  const files: PrDiffFile[] = ghFiles.map((f) => {
    const removed = f.status === "removed";
    const role = removed ? "ignored" : roleOf(f.filename);
    return { path: f.filename, status: f.status, role, note: removed ? "deleted in this PR" : role === "ignored" ? ignoredNote(f.filename) : undefined };
  });
  const prPaths = new Set(ghFiles.flatMap((f) => [f.filename, f.previous_filename].filter((x): x is string => !!x)));
  const limit = config.maxInputBytes;

  /** Downloads files for one role and concatenates them under the 50 KB input cap (headers included). */
  const collect = async (entries: { file: PrDiffFile; repo: string; sha: string; path: string }[], label: string, stripDown = false) => {
    const texts = await mapLimit(entries, 6, async (e) => ({ e, got: await rawFile(e.repo, e.sha, e.path, limit) }));
    const kept: { path: string; text: string }[] = [];
    let total = 0;
    for (const { e, got } of texts) {
      if (!got) {
        e.file.role = "ignored";
        e.file.note = "could not be downloaded";
        continue;
      }
      const text = stripDown ? stripDownSection(got.text) : got.text;
      const piece = `-- ▸ ${e.path}\n${text.trim()}\n`;
      const pieceBytes = Buffer.byteLength(piece, "utf8") + (kept.length ? 1 : 0);
      e.file.bytes = Buffer.byteLength(text, "utf8");
      if (got.truncated || total + pieceBytes > limit) {
        e.file.role = "ignored";
        e.file.note = `skipped — ${label} would exceed the ${Math.round(limit / 1000)} KB input limit`;
        warnings.push(`${e.path} was skipped: the ${label} would exceed ${Math.round(limit / 1000)} KB.`);
        continue;
      }
      total += pieceBytes;
      kept.push({ path: e.path, text });
    }
    return kept;
  };

  // Migration: head revision of the added/changed SQL files, in natural path order (V2 before V10).
  const migrationFiles = files.filter((f) => f.role === "migration").sort((a, b) => comparePaths(a.path, b.path));
  for (const f of migrationFiles) if (f.status === "modified") f.note = "an existing migration is edited by this PR";
  const migration = await collect(migrationFiles.map((file) => ({ file, repo: headRepo, sha: headSha, path: file.path })), "migration", true);
  if (!migration.length) warnings.push("No SQL migration files found in this PR. SchemaPilot imports .sql migrations (Prisma/Drizzle generate them); paste the DDL if your tool uses another format.");

  // Workload: head revision.
  const workloadFiles = files.filter((f) => f.role === "workload").sort((a, b) => comparePaths(a.path, b.path));
  const workload = await collect(workloadFiles.map((file) => ({ file, repo: headRepo, sha: headSha, path: file.path })), "workload");
  if (!workload.length) warnings.push("The PR contains no workload queries — keep or paste the hot queries this migration should serve.");

  // Schema before the PR.
  let schemaSql = "";
  let schemaSource: PrDiffResult["schemaSource"] = "none";
  const snapshotInPr = files.filter((f) => f.role === "schema");
  if (snapshotInPr.length) {
    const f = snapshotInPr[0];
    const original = ghFiles.find((x) => x.filename === f.path);
    const basePath = original?.previous_filename ?? f.path;
    const before = f.status === "added" ? null : await rawFile(baseRepo, baseSha, basePath, limit);
    const headerBytes = Buffer.byteLength(`-- ▸ ${basePath} @ base\n\n`, "utf8");
    if (before && !before.truncated && Buffer.byteLength(before.text, "utf8") + headerBytes <= limit) {
      schemaSql = concatFiles([{ path: `${basePath} @ base`, text: before.text }]);
      schemaSource = "pr_file";
      f.bytes = Buffer.byteLength(before.text, "utf8");
      f.note = "base revision used as the schema before the migration";
    } else if (f.status === "added") {
      f.note = "new snapshot — it already includes the change, so it is not used as the 'before' schema";
    }
    for (const extra of snapshotInPr.slice(1)) extra.note = "additional schema snapshot — only the first is used";
  }

  if (!schemaSql && migration.length) {
    const roots = [...new Set(migration.map((m) => migrationRoot(m.path)))];
    const tree = await ghJson<GhTree>(`${base}/git/trees/${baseSha}?recursive=1`);
    if (tree.truncated) warnings.push("The repository tree is too large to list completely; the schema may be incomplete.");
    const blobs = tree.tree.filter((t) => t.type === "blob");

    // 1) A schema snapshot near the migrations folder.
    const near = (p: string) => roots.some((r) => parentOf(p) === r || parentOf(p) === parentOf(r) || parentOf(p) === "");
    const snapshot = blobs
      .filter((b) => /(?:^|\/)(?:schema|structure)\.sql$/i.test(b.path) && !prPaths.has(b.path) && near(b.path) && (b.size ?? 0) <= limit)
      .sort((a, b) => a.path.split("/").length - b.path.split("/").length)[0];
    if (snapshot) {
      const got = await rawFile(baseRepo, baseSha, snapshot.path, limit);
      const headerBytes = Buffer.byteLength(`-- ▸ ${snapshot.path} @ base\n\n`, "utf8");
      if (got && !got.truncated && got.text.trim() && Buffer.byteLength(got.text, "utf8") + headerBytes <= limit) {
        schemaSql = concatFiles([{ path: `${snapshot.path} @ base`, text: got.text }]);
        schemaSource = "repo_snapshot";
      }
    }

    // 2) Replay the earlier up-migrations of the same folder.
    if (!schemaSql) {
      const history = blobs
        .filter((b) => /\.sql$/i.test(b.path) && !prPaths.has(b.path) && !DOWN_MIGRATION.test(b.path) && !WORKLOAD.test(b.path) && !SEED_FILE.test(b.path))
        .filter((b) => roots.some((r) => (r ? b.path.startsWith(`${r}/`) : !b.path.includes("/"))))
        .sort((a, b) => comparePaths(a.path, b.path));
      let budget = limit;
      const picked: typeof history = [];
      for (const b of history) {
        const overhead = Buffer.byteLength(`-- ▸ ${b.path}\n\n`, "utf8") + (picked.length ? 1 : 0);
        if (picked.length >= MAX_HISTORY_FILES || (b.size ?? 0) + overhead > budget) {
          warnings.push(`The migration history has ${history.length} files; only the first ${picked.length} fit the ${Math.round(limit / 1000)} KB / ${MAX_HISTORY_FILES}-file budget, so the reconstructed schema is incomplete.`);
          break;
        }
        budget -= (b.size ?? 0) + overhead;
        picked.push(b);
      }
      if (picked.length) {
        const texts = await mapLimit(picked, 8, async (b) => ({ path: b.path, got: await rawFile(baseRepo, baseSha, b.path, limit) }));
        const ok = texts.filter((t) => t.got && !t.got.truncated).map((t) => ({ path: t.path, text: stripDownSection(t.got!.text) }));
        if (ok.length) {
          schemaSql = concatFiles(ok);
          schemaSource = "migration_history";
        }
      }
    }
  }
  if (!schemaSql) warnings.push("Could not reconstruct the schema before this PR — paste the current schema DDL.");

  return {
    source: "github",
    prUrl,
    pr: { repo: baseRepo, number: ref.number, title: pull.title, state: pull.state, merged: !!pull.merged, htmlUrl: pull.html_url, headSha, baseSha },
    schemaSql,
    migrationSql: concatFiles(migration),
    workloadSql: concatFiles(workload),
    schemaSource,
    files,
    warnings,
    fetchedAt: new Date().toISOString(),
  };
}
