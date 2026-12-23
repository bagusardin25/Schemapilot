import { parse, scan, type ScanToken } from "libpg-query";

/** AST nodes come straight from the real PostgreSQL parser (libpg_query). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type PgNode = any;

export interface SqlStatement {
  index: number;
  /** Exact statement text as written (without the trailing semicolon). */
  text: string;
  /** Parse-node type, e.g. "IndexStmt", "AlterTableStmt", "SelectStmt". */
  kind: string;
  /** The parse node itself (the value under `kind`). */
  node: PgNode;
  /** Comments written directly above the statement (used for workload labels). */
  leadingComments: string;
  /** Character offsets into the original input. */
  start: number;
  end: number;
}

export class SqlParseError extends Error {
  readonly line?: number;
  readonly column?: number;
  readonly snippet?: string;
  constructor(message: string, opts: { line?: number; column?: number; snippet?: string } = {}) {
    super(message);
    this.name = "SqlParseError";
    this.line = opts.line;
    this.column = opts.column;
    this.snippet = opts.snippet;
  }
}

/** Converts libpg_query byte offsets (UTF-8) into JS string indices. */
function makeByteToChar(sql: string) {
  const bytes = Buffer.from(sql, "utf8");
  if (bytes.length === sql.length) return (b: number) => Math.min(Math.max(b, 0), sql.length);
  return (b: number) => {
    const clamped = Math.min(Math.max(b, 0), bytes.length);
    return bytes.subarray(0, clamped).toString("utf8").length;
  };
}

/** String index of a byte offset, as found in the parse tree's `location` fields. */
export function byteToChar(sql: string, byte: number): number {
  return makeByteToChar(sql)(byte);
}

function lineCol(sql: string, charIndex: number) {
  const before = sql.slice(0, charIndex);
  const line = before.split("\n").length;
  const column = charIndex - before.lastIndexOf("\n");
  return { line, column };
}

function extractComments(region: string): string {
  const out: string[] = [];
  const re = /--([^\n]*)|\/\*([\s\S]*?)\*\//g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(region))) out.push((m[1] ?? m[2] ?? "").trim());
  return out.join("\n");
}

/**
 * Splits a SQL script into statements using PostgreSQL's own grammar, so dollar quotes,
 * nested comments and semicolons inside strings never confuse the split.
 * Throws SqlParseError (with line/column) on invalid SQL.
 */
export async function splitStatements(sql: string, label = "SQL"): Promise<SqlStatement[]> {
  let result: PgNode;
  try {
    result = await parse(sql);
  } catch (err) {
    const e = err as { message?: string; sqlDetails?: { cursorPosition?: number } };
    const byteToChar = makeByteToChar(sql);
    const pos = e.sqlDetails?.cursorPosition;
    if (typeof pos === "number" && pos >= 0) {
      const ci = byteToChar(pos);
      const { line, column } = lineCol(sql, ci);
      const lineText = sql.split("\n")[line - 1] ?? "";
      throw new SqlParseError(`${label}: ${e.message ?? "syntax error"} (line ${line}, column ${column})`, {
        line,
        column,
        snippet: lineText.trim().slice(0, 160),
      });
    }
    throw new SqlParseError(`${label}: ${e.message ?? "syntax error"}`);
  }

  const stmts: PgNode[] = result?.stmts ?? [];
  const bytes = Buffer.from(sql, "utf8");
  const byteToChar = makeByteToChar(sql);
  const out: SqlStatement[] = [];
  let prevEndByte = 0;

  stmts.forEach((raw: PgNode, i: number) => {
    const startByte: number = raw.stmt_location ?? 0;
    let endByte: number = raw.stmt_len ? startByte + raw.stmt_len : bytes.length;
    // The last statement may run to end of input; trim trailing whitespace/semicolons.
    let text = bytes.subarray(startByte, endByte).toString("utf8");
    const trimmed = text.replace(/[\s;]+$/u, "");
    endByte -= Buffer.byteLength(text) - Buffer.byteLength(trimmed);
    text = trimmed;
    const region = bytes.subarray(prevEndByte, startByte).toString("utf8");
    const kind = Object.keys(raw.stmt ?? {})[0] ?? "Unknown";
    out.push({
      index: i,
      text,
      kind,
      node: raw.stmt?.[kind] ?? {},
      leadingComments: extractComments(region),
      start: byteToChar(startByte),
      end: byteToChar(endByte),
    });
    prevEndByte = endByte;
  });

  return out;
}

export interface Token {
  text: string;
  /** Character offsets. */
  start: number;
  end: number;
  /** Upper-cased keyword name, or "" for identifiers/literals/punctuation. */
  keyword: string;
  kind: string;
}

/** Tokenizes with PostgreSQL's lexer; offsets are converted to string indices. */
export async function tokenize(sql: string): Promise<Token[]> {
  const res = await scan(sql);
  const byteToChar = makeByteToChar(sql);
  return res.tokens
    .filter((t: ScanToken) => t.tokenName !== "SQL_COMMENT" && t.tokenName !== "C_COMMENT")
    .map((t: ScanToken) => {
      const start = byteToChar(t.start);
      const end = byteToChar(t.end);
      const text = sql.slice(start, end);
      return {
        text,
        start,
        end,
        keyword: t.keywordName === "NO_KEYWORD" ? "" : text.toUpperCase(),
        kind: t.tokenName,
      };
    });
}

/**
 * Splits `ALTER TABLE [IF EXISTS] [ONLY] name sub1, sub2, ...` into its head and the exact
 * text of each subcommand (top-level comma split), in the same order as the AST's cmds.
 */
export async function alterTableParts(text: string): Promise<{ head: string; parts: string[] } | null> {
  const toks = await tokenize(text);
  if (toks[0]?.keyword !== "ALTER" || toks[1]?.keyword !== "TABLE") return null;
  let i = 2;
  if (toks[i]?.keyword === "IF" && toks[i + 1]?.keyword === "EXISTS") i += 2;
  if (toks[i]?.keyword === "ONLY") i++;
  i++; // relation name
  while (toks[i]?.text === "." && toks[i + 1]) i += 2;
  if (toks[i]?.text === "*") i++;
  if (!toks[i]) return null;
  const head = text.slice(0, toks[i].start).trimEnd();
  const parts: string[] = [];
  let depth = 0;
  let start = toks[i].start;
  for (let k = i; k < toks.length; k++) {
    const t = toks[k];
    if (t.text === "(" || t.text === "[") depth++;
    else if (t.text === ")" || t.text === "]") depth--;
    else if (t.text === "," && depth === 0) {
      parts.push(text.slice(start, t.start).trim());
      start = toks[k + 1]?.start ?? t.end;
    }
  }
  parts.push(text.slice(start).trim().replace(/;\s*$/, ""));
  return { head, parts: parts.filter(Boolean) };
}

/** Returns statement text with the given character spans replaced (spans must not overlap). */
export function spliceText(text: string, edits: { start: number; end: number; replacement: string }[]): string {
  const sorted = [...edits].sort((a, b) => b.start - a.start);
  let out = text;
  for (const e of sorted) out = out.slice(0, e.start) + e.replacement + out.slice(e.end);
  return out;
}

/**
 * Joins blocks back into a script, one per paragraph. A block is either a statement
 * (optionally preceded by `--` comment lines) or a comment-only block; statements get a
 * terminating semicolon. Blocks must not end with a comment line.
 */
export function joinStatements(blocks: string[]): string {
  return blocks
    .map((b) => b.trim())
    .filter(Boolean)
    .map((b) => {
      const commentOnly = b.split("\n").every((l) => l.trim() === "" || l.trim().startsWith("--"));
      return commentOnly || b.endsWith(";") ? b : `${b};`;
    })
    .join("\n\n");
}
