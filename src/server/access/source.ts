import { comparePaths, ghJson, GitHubImportError, mapLimit, rawFile, stripDownSection } from "../github";
import type { ProjectFile } from "./types";

/** Reads the migrations of a public Supabase project from GitHub. */

export interface ProjectSource {
  repo: string;
  sha: string;
  files: ProjectFile[];
  folder: string;
  warnings: string[];
}

const REPO_URL = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?(?:[/?#].*)?$/i;
const MAX_FILES = 600;
const MAX_FILE_BYTES = 1_000_000;
const MAX_TOTAL_BYTES = 5_000_000;

export function parseRepoUrl(input: string): { owner: string; repo: string } | null {
  const m = REPO_URL.exec(input.trim());
  return m && !/^\.{1,2}$/.test(m[2]) ? { owner: m[1], repo: m[2] } : null;
}

const NOT_FORWARD = /(?:^|\/)(?:down\.sql|[^/]*[._-]down\.sql|[^/]*rollback[^/]*\.sql|seed[^/]*\.sql)$|(?:^|\/)(?:seeds?|tests?|snippets|node_modules)\//i;

/**
 * The folder that holds the project's migrations: supabase/migrations wherever it sits in the
 * repository (the one with the most files when there are several), otherwise a declarative
 * supabase/schemas folder.
 */
export function pickMigrations(paths: string[]): { folder: string; paths: string[] } | null {
  for (const dir of ["migrations", "schemas"]) {
    const groups = new Map<string, string[]>();
    for (const p of paths) {
      const m = new RegExp(`^((?:.*/)?supabase/${dir})/.+\\.sql$`, "i").exec(p);
      if (m && !NOT_FORWARD.test(p.slice(m[1].length))) groups.set(m[1], [...(groups.get(m[1]) ?? []), p]);
    }
    const best = [...groups].sort((a, b) => b[1].length - a[1].length || a[0].length - b[0].length)[0];
    if (best) return { folder: best[0], paths: best[1].sort(comparePaths) };
  }
  return null;
}

export async function importProject(url: string): Promise<ProjectSource> {
  const ref = parseRepoUrl(url);
  if (!ref) throw new GitHubImportError(400, "invalid_repo_url", "Expected a repository URL like https://github.com/owner/repo.");
  const base = `/repos/${ref.owner}/${ref.repo}`;
  const repo = await ghJson<{ full_name: string; private?: boolean; default_branch: string }>(base).catch((e: unknown) => {
    if (e instanceof GitHubImportError && e.status === 404) throw new GitHubImportError(404, "repo_not_found", "There is no public repository at that link. If it is private, paste the SQL of your migrations instead.");
    throw e;
  });
  // The server's token may see more than the visitor does.
  if (repo.private) throw new GitHubImportError(403, "github_forbidden", "This repository is private. Paste the SQL of your migrations instead.");
  const head = await ghJson<{ sha: string }>(`${base}/commits/${encodeURIComponent(repo.default_branch)}`);
  const tree = await ghJson<{ truncated: boolean; tree: { path: string; type: string; size?: number }[] }>(`${base}/git/trees/${head.sha}?recursive=1`);
  const warnings: string[] = [];
  if (tree.truncated) warnings.push("The repository is too large to list completely; some migrations may be missing.");
  const sizes = new Map(tree.tree.filter((t) => t.type === "blob").map((t) => [t.path, t.size ?? 0]));
  const picked = pickMigrations([...sizes.keys()]);
  if (!picked) throw new GitHubImportError(404, "no_migrations", "No supabase/migrations folder found in this repository. Run supabase db pull to create one, or paste the SQL instead.");
  let total = 0;
  const paths = picked.paths.filter((p) => {
    const size = sizes.get(p)!;
    if (size > MAX_FILE_BYTES || total + size > MAX_TOTAL_BYTES) {
      warnings.push(`${p} was skipped: it is too large.`);
      return false;
    }
    total += size;
    return true;
  });
  if (paths.length > MAX_FILES) warnings.push(`Only the first ${MAX_FILES} of ${paths.length} migrations were read.`);
  const files = await mapLimit(paths.slice(0, MAX_FILES), 12, async (path) => {
    const got = await rawFile(repo.full_name, head.sha, path, MAX_FILE_BYTES);
    if (!got || got.truncated) warnings.push(`${path} could not be read.`);
    return { path, sql: got && !got.truncated ? stripDownSection(got.text) : "" };
  });
  return { repo: repo.full_name, sha: head.sha, files: files.filter((f) => f.sql.trim()), folder: picked.folder, warnings };
}
