import { parse } from "libpg-query";

/** AST nodes come straight from the real PostgreSQL parser (libpg_query). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type PgNode = any;

export interface SqlStatement {
  /** Exact statement text as written (without the trailing semicolon). */
  text: string;
  /** Parse-node type, e.g. "CreatePolicyStmt", "AlterTableStmt", "GrantStmt". */
  kind: string;
  /** The parse node itself (the value under `kind`). */
  node: PgNode;
}

/**
 * Splits a SQL script into statements using PostgreSQL's own grammar, so dollar quotes,
 * nested comments and semicolons inside strings never confuse the split. Throws on invalid SQL.
 */
export async function splitStatements(sql: string): Promise<SqlStatement[]> {
  const result: PgNode = await parse(sql);
  // Positions in the parse tree are byte offsets.
  const bytes = Buffer.from(sql, "utf8");
  return (result?.stmts ?? []).map((raw: PgNode): SqlStatement => {
    const start: number = raw.stmt_location ?? 0;
    const end: number = raw.stmt_len ? start + raw.stmt_len : bytes.length;
    const kind = Object.keys(raw.stmt ?? {})[0] ?? "Unknown";
    return { text: bytes.subarray(start, end).toString("utf8").replace(/[\s;]+$/u, ""), kind, node: raw.stmt?.[kind] ?? {} };
  });
}
