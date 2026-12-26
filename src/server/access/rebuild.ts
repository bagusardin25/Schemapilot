import type { Sandbox } from "../sandbox/client";
import { splitStatements } from "../sql/parser";
import { EXPLICIT_GRANTS_SINCE, REVOKE_DEFAULT_GRANTS } from "./supabase-shim";
import type { ProjectFile } from "./types";

/**
 * Replays a project's migrations. Real histories are messy (files out of order, extensions the
 * sandbox lacks, a statement that never worked), so one failing statement never stops the
 * check: it is recorded, retried once its dependencies exist, and reported.
 */

export interface RebuildIssue {
  /** Names in the statement, lower-cased: findings about these tables are less certain. */
  mentions: string[];
  path: string;
  kind: string;
  statement: string;
  error: string;
}

export interface RebuildResult {
  files: number;
  statements: number;
  /** Statements that decide who can access what: tables, rules, grants, functions, views. */
  relevant: number;
  relevantApplied: number;
  issues: RebuildIssue[];
}

interface Statement {
  path: string;
  kind: string;
  text: string;
}

const RELEVANT = new Set([
  "CreateStmt",
  "AlterTableStmt",
  "CreatePolicyStmt",
  "AlterPolicyStmt",
  "CreateFunctionStmt",
  "AlterFunctionStmt",
  "ViewStmt",
  "GrantStmt",
  "GrantRoleStmt",
  "CreateTrigStmt",
  "CreateEnumStmt",
  "AlterEnumStmt",
  "CompositeTypeStmt",
  "CreateDomainStmt",
  "DropStmt",
  "RenameStmt",
  "CreateSchemaStmt",
  "DoStmt",
  "AlterDefaultPrivilegesStmt",
  "CreateTableAsStmt",
  "Unparsed",
]);

/** Types from extensions the sandbox does not ship become text: access rules never depend on them. */
function neutralizeTypes(sql: string): string {
  return sql
    .replace(/\b(?:extensions\.|public\.)?(?:vector|halfvec|sparsevec)\s*\(\s*\d+\s*\)/gi, "text")
    .replace(/\b(?:extensions\.|public\.|gis\.)?(?:geography|geometry)\s*\(\s*[a-z]+\s*(?:,\s*\d+\s*)?\)/gi, "text")
    .replace(/((?:^|[,(])\s*"?[a-z_]+"?\s+)(?:extensions\.|public\.)?(?:vector|geography|geometry)(?=\s*(?:,|\)|not\s+null|null|default))/gim, "$1text");
}

/**
 * Cuts a script at top-level semicolons without parsing it, respecting quotes, dollar quotes
 * and comments. Only used when PostgreSQL's parser rejects the whole file, so one bad
 * statement does not take its neighbours down.
 */
export function roughSplit(sql: string): string[] {
  const out: string[] = [];
  let start = 0;
  let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    if (c === "'" || c === '"') {
      i++;
      while (i < sql.length && (sql[i] !== c || sql[i + 1] === c)) i += sql[i] === c ? 2 : 1;
      i++;
    } else if (c === "-" && sql[i + 1] === "-") {
      while (i < sql.length && sql[i] !== "\n") i++;
    } else if (c === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2);
      i = end < 0 ? sql.length : end + 2;
    } else if (c === "$") {
      const tag = /^\$[A-Za-z_]?\w*\$/.exec(sql.slice(i, i + 66))?.[0];
      if (!tag) {
        i++;
        continue;
      }
      const end = sql.indexOf(tag, i + tag.length);
      i = end < 0 ? sql.length : end + tag.length;
    } else if (c === ";") {
      out.push(sql.slice(start, i));
      start = ++i;
    } else i++;
  }
  out.push(sql.slice(start));
  return out.map((s) => s.trim()).filter((s) => s.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, "").trim());
}

async function statementsOf(file: ProjectFile): Promise<Statement[]> {
  const sql = neutralizeTypes(file.sql.replace(/^\uFEFF/, ""));
  try {
    return (await splitStatements(sql)).map((s) => ({ path: file.path, kind: s.kind, text: s.text }));
  } catch {
    const out: Statement[] = [];
    for (const piece of roughSplit(sql)) {
      try {
        for (const s of await splitStatements(piece)) out.push({ path: file.path, kind: s.kind, text: s.text });
      } catch {
        out.push({ path: file.path, kind: "Unparsed", text: piece });
      }
    }
    return out;
  }
}

/** The object is already in the wanted state, so nothing was lost. */
const harmless = (s: Statement, error: string) =>
  /already exists|is already a member|already (?:has|contains)/i.test(error) || (/^\s*(?:drop|alter\s+table\s[^;]*\sdrop)\b/i.test(s.text) && /does not exist/i.test(error));

const migrationDate = (path: string) => /(\d{8})\d{0,6}[_-]?[^/]*$/.exec(path)?.[1] ?? "";

export async function rebuildProject(sb: Sandbox, files: ProjectFile[]): Promise<RebuildResult> {
  const pending: { s: Statement; error: string }[] = [];
  let statements = 0;
  let relevant = 0;
  let explicitGrants = false;

  for (const file of files) {
    if (!explicitGrants && migrationDate(file.path) >= EXPLICIT_GRANTS_SINCE) {
      await sb.exec(REVOKE_DEFAULT_GRANTS);
      explicitGrants = true;
    }
    const list = (await statementsOf(file)).filter((s) => s.kind !== "TransactionStmt" && s.kind !== "VariableSetStmt");
    if (!list.length) continue;
    statements += list.length;
    relevant += list.filter((s) => RELEVANT.has(s.kind)).length;
    // The whole file in one go is the fast path; it is all-or-nothing, so a failure falls back
    // to one statement at a time.
    if (!list.some((s) => s.kind === "Unparsed" || s.kind === "CreateExtensionStmt" || /\bconcurrently\b/i.test(s.text))) {
      try {
        await sb.exec(list.map((s) => `${s.text};`).join("\n"));
        continue;
      } catch {
        // one of the statements fails: find out which
      }
    }
    for (const s of list) {
      try {
        await sb.exec(s.text);
      } catch (e) {
        const error = (e as Error).message;
        if (!harmless(s, error)) pending.push({ s, error });
      }
    }
  }

  // Files are sometimes named out of order: retry what was missing something.
  let open = pending;
  for (let round = 0; round < 2 && open.some((p) => /does not exist/i.test(p.error)); round++) {
    const still: typeof open = [];
    for (const p of open) {
      if (!RELEVANT.has(p.s.kind) || p.s.kind === "DropStmt" || !/does not exist/i.test(p.error)) {
        still.push(p);
        continue;
      }
      try {
        await sb.exec(p.s.text);
      } catch (e) {
        const error = (e as Error).message;
        if (!harmless(p.s, error)) still.push({ s: p.s, error });
      }
    }
    if (still.length === open.length) break;
    open = still;
  }
  // A migration may have changed these for the session.
  await sb.exec("RESET ROLE; SET search_path = public, extensions; SET row_security = on;");

  const lost = open.filter((p) => RELEVANT.has(p.s.kind));
  return {
    files: files.length,
    statements,
    relevant,
    relevantApplied: relevant - lost.length,
    issues: open.map((p) => ({ mentions: [...new Set(p.s.text.toLowerCase().match(/[a-z_][\w$]*/g) ?? [])], path: p.s.path, kind: p.s.kind, statement: p.s.text.replace(/\s+/g, " ").slice(0, 200), error: p.error })),
  };
}

/** Functions of which a later version, or a change to who may call them, did not run here. */
export function uncertainFunctions(result: RebuildResult, functions: { name: string; label: string }[]): string[] {
  const issues = result.issues.filter((i) => /^(?:CreateFunction|AlterFunction|Grant|Drop|Rename|Do)Stmt$|^Unparsed$/.test(i.kind));
  return functions.filter((f) => issues.some((i) => i.mentions.includes(f.name.toLowerCase()) || (/^(?:Do|Grant)Stmt$|^Unparsed$/.test(i.kind) && i.mentions.includes("revoke") && i.mentions.includes("functions")))).map((f) => f.label);
}

/** Tables whose own access statements did not all run here, so the hosted project may differ. */
export function uncertainTables(result: RebuildResult, tables: string[]): Set<string> {
  const out = new Set<string>();
  for (const i of result.issues) {
    if (!RELEVANT.has(i.kind) || /^Create(?:Trig|Function|Enum|Domain)Stmt$|^ViewStmt$/.test(i.kind)) continue;
    const dynamic = (i.kind === "DoStmt" || i.kind === "Unparsed") && i.mentions.includes("security");
    for (const t of tables) if (dynamic || i.mentions.includes(t.toLowerCase())) out.add(t);
  }
  return out;
}
