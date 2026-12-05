import { config } from "../config";
import { isTimeDependent, relationNames, walk } from "./ast";
import { SqlParseError, splitStatements, type PgNode } from "./parser";

export interface WorkloadQuery {
  /** Stable id such as Q1 / W1 (taken from a `-- [READ Q1] label` comment when present). */
  id: string;
  label: string;
  type: "READ" | "WRITE";
  sql: string;
  kind: string;
  node: PgNode;
  tables: string[];
  timeDependent: boolean;
  hasOrderBy: boolean;
  hasLimit: boolean;
}

const READ_KINDS = new Set(["SelectStmt"]);
const WRITE_KINDS = new Set(["InsertStmt", "UpdateStmt", "DeleteStmt", "MergeStmt"]);
const LABEL_RE = /\[\s*(READ|WRITE)\s+([A-Za-z]{0,3}\d{1,3})\s*\]\s*(.*)/i;

function hasDataModifyingCte(node: PgNode): boolean {
  let found = false;
  walk(node?.withClause ?? {}, (type) => {
    if (WRITE_KINDS.has(type)) found = true;
  });
  return found;
}

function defaultLabel(kind: string, tables: string[]): string {
  const verb =
    kind === "SelectStmt" ? "SELECT" : kind.replace("Stmt", "").toUpperCase();
  return `${verb} on ${tables[0] ?? "query"}`;
}

/**
 * Parses the workload script into labelled READ/WRITE queries. Statement types are taken
 * from the AST (never from the label), so a mislabelled INSERT is still treated as a write.
 */
export async function parseWorkload(sql: string): Promise<WorkloadQuery[]> {
  // Blank or comment-only input is "no workload", not a syntax error.
  const blank = !sql
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/--[^\n]*/g, "")
    .trim();
  if (blank) return [];
  const stmts = await splitStatements(sql, "Workload SQL");
  // No workload is allowed: the audit then has nothing to benchmark and covers lock safety only.
  if (stmts.length === 0) return [];
  if (stmts.length > config.maxWorkloadQueries) {
    throw new SqlParseError(
      `Workload SQL: ${stmts.length} statements found; the sandbox benchmarks at most ${config.maxWorkloadQueries}.`
    );
  }

  const used = new Set<string>();
  let readN = 0;
  let writeN = 0;
  const out: WorkloadQuery[] = [];

  for (const s of stmts) {
    const isRead = READ_KINDS.has(s.kind) && !s.node.intoClause && !hasDataModifyingCte(s.node);
    const isWrite = WRITE_KINDS.has(s.kind) || (READ_KINDS.has(s.kind) && hasDataModifyingCte(s.node));
    if (!isRead && !isWrite) {
      throw new SqlParseError(
        `Workload SQL: statement ${s.index + 1} is a ${s.kind.replace("Stmt", "")} — the workload may only contain SELECT, INSERT, UPDATE, DELETE or MERGE (put DDL in the schema or migration).`
      );
    }
    const type = isRead ? "READ" : "WRITE";
    if (type === "READ") readN++;
    else writeN++;

    const tables = relationNames(s.node);
    const m = LABEL_RE.exec(s.leadingComments.split("\n").reverse().find((l) => LABEL_RE.test(l)) ?? "");
    let id = m ? m[2].toUpperCase() : type === "READ" ? `Q${readN}` : `W${writeN}`;
    if (used.has(id)) {
      let k = 2;
      while (used.has(`${id}_${k}`)) k++;
      id = `${id}_${k}`;
    }
    used.add(id);
    const label = (m?.[3] ?? "").replace(/\s*\(.*\)\s*$/, "").trim() || defaultLabel(s.kind, tables);

    out.push({
      id,
      label,
      type,
      sql: s.text,
      kind: s.kind,
      node: s.node,
      tables,
      timeDependent: isTimeDependent(s.node),
      hasOrderBy: Boolean(s.node.sortClause?.length),
      hasLimit: Boolean(s.node.limitCount),
    });
  }
  return out;
}
