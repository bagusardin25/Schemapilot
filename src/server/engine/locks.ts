import type { LockHazard, LockMode } from "@/lib/types";
import { funcName, lastName, literalOf, nameList, typeNameToSql } from "../sql/ast";
import { alterTableParts, type PgNode, type SqlStatement } from "../sql/parser";
import { findColumn, findTable, type CatalogSnapshot } from "./introspect";
import type { StatementRun } from "./migration";

/**
 * Deterministic lock classifier (non-LLM). Walks migration statements in order, tracking
 * transaction blocks, lock_timeout and constraints added along the way, and flags operations
 * that block production traffic. Rules are size-independent; measured sandbox timings are
 * attached as evidence.
 */

export interface LockFinding extends LockHazard {
  rule: string;
  statementIndex: number;
  table?: string;
  /** critical and high findings block Gate 1. */
  blocking: boolean;
}

export interface LockContext {
  baseline: CatalogSnapshot;
  hotTables?: Set<string>;
  runs?: StatementRun[];
  rowsByTable?: Record<string, number>;
  idPrefix?: string;
}

const VOLATILE_FNS = new Set([
  "random",
  "gen_random_uuid",
  "uuid_generate_v1",
  "uuid_generate_v1mc",
  "uuid_generate_v4",
  "uuidv4",
  "uuidv7",
  "clock_timestamp",
  "timeofday",
  "nextval",
  "txid_current",
  "pg_current_xact_id",
  "random_normal",
]);
const SERIAL_TYPES = new Set(["serial", "bigserial", "smallserial", "serial2", "serial4", "serial8"]);

function oneLine(s: string, max = 320) {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function hasVolatile(n: PgNode): string | null {
  let hit: string | null = null;
  const visit = (x: PgNode) => {
    if (hit || !x || typeof x !== "object") return;
    if (Array.isArray(x)) return x.forEach(visit);
    for (const [k, v] of Object.entries(x)) {
      if (k === "FuncCall" && VOLATILE_FNS.has(funcName(v))) hit = `${funcName(v)}()`;
      else if (v && typeof v === "object") visit(v);
    }
  };
  visit(n);
  return hit;
}

function relName(rv: PgNode): string {
  if (!rv) return "";
  return rv.schemaname && rv.schemaname !== "public" ? `${rv.schemaname}.${rv.relname}` : rv.relname;
}

function isNotNullCheck(def: string, col: string): boolean {
  const c = col.replace(/"/g, "");
  return new RegExp(`^CHECK\\s*\\(+\\s*"?${c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"?\\s+IS\\s+NOT\\s+NULL\\s*\\)+`, "i").test(def);
}

function typeIsSafeChange(oldType: string, newType: string): boolean {
  const o = oldType.toLowerCase().replace(/\s+/g, " ");
  const n = newType.toLowerCase().replace(/\s+/g, " ");
  if (o === n) return true;
  const vc = (t: string) => /^(character varying|varchar)(\((\d+)\))?$/.exec(t);
  const ov = vc(o);
  const nv = vc(n);
  if ((ov || o === "text") && (n === "text" || (nv && !nv[3]))) return true;
  if (ov && nv && ov[3] && nv[3] && Number(nv[3]) >= Number(ov[3])) return true;
  const num = (t: string) => /^numeric(\((\d+),\s*(\d+)\))?$/.exec(t);
  const on = num(o);
  const nn = num(n);
  if (on && nn) {
    if (!nn[1]) return true;
    if (on[1] && Number(nn[2]) >= Number(on[2]) && nn[3] === on[3]) return true;
  }
  return false;
}

interface Tracker {
  inTx: boolean;
  lockTimeout: boolean;
  localTimeout: boolean;
  created: Set<string>;
  /** constraint name → state of CHECK (col IS NOT NULL) helpers added in this migration */
  nnChecks: Map<string, { table: string; column: string; validated: boolean }>;
  /** `table.column` renamed away inside the current transaction → its RENAME finding (if any). */
  renamedAway: Map<string, LockFinding | null>;
}

export async function classifyLocks(stmts: SqlStatement[], ctx: LockContext): Promise<LockFinding[]> {
  const findings: LockFinding[] = [];
  const tr: Tracker = { inTx: false, lockTimeout: false, localTimeout: false, created: new Set(), nnChecks: new Map(), renamedAway: new Map() };
  const prefix = ctx.idPrefix ?? "lh";
  const hot = ctx.hotTables ?? new Set<string>();

  const evidenceFor = (idx: number, table?: string) => {
    const run = ctx.runs?.find((r) => r.index === idx);
    if (!run || !run.ok) return undefined;
    const rows = table ? ctx.rowsByTable?.[table.replace(/"/g, "")] : undefined;
    const parts = [`${run.ms < 10 ? run.ms.toFixed(2) : Math.round(run.ms)} ms in the sandbox${rows ? ` on ${rows.toLocaleString("en-US")} rows` : ""}`];
    if (run.rewritten.length) parts.push(`table rewrite observed (relfilenode changed: ${run.rewritten.join(", ")})`);
    return parts.join("; ");
  };
  const rewroteIn = (idx: number) => ctx.runs?.find((r) => r.index === idx)?.rewritten ?? null;

  const push = (f: Omit<LockFinding, "id" | "blocking">) => {
    findings.push({ ...f, id: `${prefix}-${findings.length + 1}`, blocking: f.severity === "critical" || f.severity === "high" });
  };
  const existing = (table: string) => !tr.created.has(table) && Boolean(findTable(ctx.baseline, table));
  const hotNote = (table: string) => (hot.has(table) ? " This table is on the workload's hot path." : "");
  const timeoutFinding = (idx: number, stmt: string, table: string, lockMode: LockMode, what: string) => {
    if (tr.lockTimeout || tr.localTimeout || !existing(table)) return;
    push({
      rule: "MISSING_LOCK_TIMEOUT",
      statementIndex: idx,
      statement: stmt,
      table,
      lockMode,
      severity: "high",
      impact: `${what} needs ${lockMode} on ${table}. The change itself is instant, but without lock_timeout the statement waits behind any long-running query and every new query on ${table} queues behind it (lock-queue outage).${hotNote(table)}`,
      remediation: "SET lock_timeout = '2s' before the statement (retry on timeout) and keep it in its own short transaction.",
      evidence: evidenceFor(idx, table),
    });
  };

  for (const s of stmts) {
    const n = s.node;
    const idx = s.index;
    const text = oneLine(s.text);
    switch (s.kind) {
      case "TransactionStmt": {
        const k: string = n.kind ?? "";
        if (k === "TRANS_STMT_BEGIN" || k === "TRANS_STMT_START") tr.inTx = true;
        if (["TRANS_STMT_COMMIT", "TRANS_STMT_ROLLBACK", "TRANS_STMT_COMMIT_PREPARED", "TRANS_STMT_ROLLBACK_PREPARED"].includes(k)) {
          tr.inTx = false;
          tr.localTimeout = false;
          tr.renamedAway.clear();
        }
        break;
      }
      case "VariableSetStmt": {
        if (String(n.name).toLowerCase() !== "lock_timeout") break;
        const v = literalOf(n.args?.[0]);
        const on =
          n.kind === "VAR_SET_VALUE" &&
          v !== null &&
          ((v.kind === "int" && v.value > 0) || (v.kind === "string" && !/^\s*0+\s*(ms|s|min)?\s*$/i.test(v.value)));
        if (n.is_local) tr.localTimeout = on;
        else tr.lockTimeout = on;
        break;
      }
      case "VariableShowStmt":
        break;
      case "CreateStmt": {
        tr.created.add(relName(n.relation));
        break;
      }
      case "IndexStmt": {
        const table = relName(n.relation);
        if (!existing(table)) break;
        if (!n.concurrent) {
          push({
            rule: "INDEX_NOT_CONCURRENT",
            statementIndex: idx,
            statement: text,
            table,
            lockMode: "SHARE",
            severity: "critical",
            impact: `Holds a SHARE lock on ${table} for the entire index build: every INSERT, UPDATE and DELETE on ${table} waits until it finishes.${hotNote(table)}`,
            remediation: "Use CREATE INDEX CONCURRENTLY outside any transaction block; if a concurrent build fails, drop the INVALID index and retry.",
            evidence: evidenceFor(idx, table),
          });
        } else if (tr.inTx) {
          push({
            rule: "CONCURRENT_IN_TRANSACTION",
            statementIndex: idx,
            statement: text,
            table,
            lockMode: "SHARE UPDATE EXCLUSIVE",
            severity: "high",
            impact: "PostgreSQL rejects CREATE INDEX CONCURRENTLY inside a transaction block — the migration fails at this statement.",
            remediation: "Run it as a standalone statement outside BEGIN/COMMIT (disable the migration tool's wrapping transaction for this step).",
          });
        }
        break;
      }
      case "DropStmt": {
        const type: string = n.removeType;
        const objs: string[] = (n.objects ?? []).map((o: PgNode) => nameList(o.List?.items ?? []).join("."));
        if (type === "OBJECT_INDEX") {
          if (!n.concurrent) {
            push({
              rule: "DROP_INDEX_NOT_CONCURRENT",
              statementIndex: idx,
              statement: text,
              table: objs[0],
              lockMode: "ACCESS EXCLUSIVE",
              severity: tr.lockTimeout || tr.localTimeout ? "medium" : "high",
              impact: "DROP INDEX takes ACCESS EXCLUSIVE on the parent table, blocking reads and writes while it waits for and holds the lock.",
              remediation: "Use DROP INDEX CONCURRENTLY (one index per statement, outside a transaction block).",
            });
          } else if (tr.inTx) {
            push({
              rule: "CONCURRENT_IN_TRANSACTION",
              statementIndex: idx,
              statement: text,
              lockMode: "SHARE UPDATE EXCLUSIVE",
              severity: "high",
              impact: "PostgreSQL rejects DROP INDEX CONCURRENTLY inside a transaction block — the migration fails at this statement.",
              remediation: "Run it as a standalone statement outside BEGIN/COMMIT.",
            });
          }
        } else if (type === "OBJECT_TABLE") {
          for (const o of objs) {
            if (!existing(o)) continue;
            push({
              rule: "DROP_TABLE",
              statementIndex: idx,
              statement: text,
              table: o,
              lockMode: "ACCESS EXCLUSIVE",
              severity: "medium",
              impact: `Dropping ${o} is irreversible: its data cannot be restored by a rollback script, and code still querying it will fail.`,
              remediation: "Stop all reads/writes in application code first, keep a backup, and drop in a later contract migration.",
            });
          }
        } else if (type === "OBJECT_TRIGGER") {
          const table = objs[0]?.split(".").slice(0, -1).join(".");
          if (table) timeoutFinding(idx, text, table, "ACCESS EXCLUSIVE", "DROP TRIGGER");
        }
        break;
      }
      case "RenameStmt": {
        const table = relName(n.relation);
        if (!table || !existing(table)) break;
        if (n.renameType === "OBJECT_COLUMN" && n.subname && n.newname) {
          // Constraints follow the column through a rename.
          for (const st of tr.nnChecks.values()) if (st.table === table && st.column === n.subname) st.column = n.newname;
          // X → X_old then X_new → X inside one short transaction is the swap step of an
          // expand/contract change: readers keep using the same name, so neither rename is a hazard.
          const swapped = tr.inTx && tr.renamedAway.has(`${table}.${n.newname}`);
          if (swapped) {
            const prior = tr.renamedAway.get(`${table}.${n.newname}`);
            if (prior) findings.splice(findings.indexOf(prior), 1);
            tr.renamedAway.delete(`${table}.${n.newname}`);
            timeoutFinding(idx, text, table, "ACCESS EXCLUSIVE", "RENAME");
            break;
          }
        }
        push({
          rule: "RENAME",
          statementIndex: idx,
          statement: text,
          table,
          lockMode: "ACCESS EXCLUSIVE",
          severity: "medium",
          impact: "Renaming breaks every running query or ORM model that still uses the old name until the application is redeployed.",
          remediation: "Expand/contract: introduce the new name alongside the old one, migrate readers and writers, then remove the old name.",
        });
        if (tr.inTx && n.renameType === "OBJECT_COLUMN" && n.subname) tr.renamedAway.set(`${table}.${n.subname}`, findings[findings.length - 1]);
        timeoutFinding(idx, text, table, "ACCESS EXCLUSIVE", "RENAME");
        break;
      }
      case "CreateTrigStmt": {
        const table = relName(n.relation);
        timeoutFinding(idx, text, table, "SHARE ROW EXCLUSIVE", "CREATE TRIGGER");
        break;
      }
      case "TruncateStmt": {
        for (const rel of n.relations ?? []) {
          const table = relName(rel.RangeVar);
          if (!existing(table)) continue;
          push({
            rule: "TRUNCATE",
            statementIndex: idx,
            statement: text,
            table,
            lockMode: "ACCESS EXCLUSIVE",
            severity: "high",
            impact: `TRUNCATE takes ACCESS EXCLUSIVE on ${table} and irreversibly deletes all rows.`,
            remediation: "Avoid TRUNCATE in migrations on live tables; delete in batches or swap tables behind a view.",
          });
        }
        break;
      }
      case "LockStmt": {
        const mode = Number(n.mode ?? 0);
        if (mode >= 6) {
          for (const rel of n.relations ?? []) {
            const table = relName(rel.RangeVar);
            push({
              rule: "EXPLICIT_LOCK",
              statementIndex: idx,
              statement: text,
              table,
              lockMode: mode >= 8 ? "ACCESS EXCLUSIVE" : mode === 7 ? "EXCLUSIVE" : "SHARE ROW EXCLUSIVE",
              severity: "high",
              impact: `Explicit LOCK TABLE blocks concurrent writes${mode >= 8 ? " and reads" : ""} on ${table} until the transaction ends.`,
              remediation: "Remove the explicit lock; rely on the minimal locks of each DDL statement plus lock_timeout.",
            });
          }
        }
        break;
      }
      case "VacuumStmt": {
        const full = (n.options ?? []).some((o: PgNode) => String(o.DefElem?.defname).toLowerCase() === "full");
        if (full) {
          push({
            rule: "TABLE_REWRITE",
            statementIndex: idx,
            statement: text,
            lockMode: "ACCESS EXCLUSIVE",
            severity: "critical",
            impact: "VACUUM FULL rewrites the table under ACCESS EXCLUSIVE, blocking all reads and writes.",
            remediation: "Use plain VACUUM, or pg_repack for online compaction.",
            evidence: evidenceFor(idx),
          });
        }
        break;
      }
      case "ClusterStmt": {
        push({
          rule: "TABLE_REWRITE",
          statementIndex: idx,
          statement: text,
          table: relName(n.relation),
          lockMode: "ACCESS EXCLUSIVE",
          severity: "critical",
          impact: "CLUSTER rewrites the table under ACCESS EXCLUSIVE, blocking all reads and writes.",
          remediation: "Use pg_repack, or rely on a correlated index without physically reordering.",
        });
        break;
      }
      case "ReindexStmt": {
        const conc = (n.params ?? []).some((o: PgNode) => String(o.DefElem?.defname).toLowerCase() === "concurrently");
        if (!conc) {
          push({
            rule: "REINDEX_NOT_CONCURRENT",
            statementIndex: idx,
            statement: text,
            table: relName(n.relation),
            lockMode: "SHARE",
            severity: "high",
            impact: "REINDEX without CONCURRENTLY blocks writes to the table (and reads that use the index) during the rebuild.",
            remediation: "Use REINDEX ... CONCURRENTLY.",
          });
        }
        break;
      }
      case "RefreshMatViewStmt": {
        if (!n.concurrent) {
          push({
            rule: "REFRESH_MATVIEW",
            statementIndex: idx,
            statement: text,
            table: relName(n.relation),
            lockMode: "ACCESS EXCLUSIVE",
            severity: "high",
            impact: "REFRESH MATERIALIZED VIEW without CONCURRENTLY blocks every read of the view until the refresh finishes.",
            remediation: "Add a unique index on the view and use REFRESH MATERIALIZED VIEW CONCURRENTLY.",
          });
        }
        break;
      }
      case "UpdateStmt":
      case "DeleteStmt": {
        const table = relName(n.relation);
        if (!existing(table)) break;
        const where = JSON.stringify(n.whereClause ?? null);
        const batched = /BETWEEN|"<"|"<="/.test(where) && /id/.test(where);
        if (!batched) {
          push({
            rule: "UNBATCHED_DML",
            statementIndex: idx,
            statement: text,
            table,
            lockMode: "ROW EXCLUSIVE",
            severity: "medium",
            impact: `A single ${s.kind === "UpdateStmt" ? "UPDATE" : "DELETE"} over ${table} locks every matched row until commit and produces a burst of WAL and dead tuples.`,
            remediation: "Batch by primary-key ranges (for example 5,000 rows per transaction) outside the schema-change transaction.",
            evidence: evidenceFor(idx, table),
          });
        }
        break;
      }
      case "AlterTableStmt": {
        if (n.objtype && n.objtype !== "OBJECT_TABLE") break;
        const table = relName(n.relation);
        if (!existing(table)) break;
        const parts = await alterTableParts(s.text);
        const cmds: PgNode[] = (n.cmds ?? []).map((c: PgNode) => c.AlterTableCmd);
        cmds.forEach((cmd, ci) => {
          const subText = parts && parts.parts[ci] ? oneLine(`${parts.head} ${parts.parts[ci]}`) : text;
          const blockingBefore = findings.length;
          classifyAlterCmd(cmd, { idx, subText, table, tr, ctx, push, evidenceFor, rewroteIn, hotNote });
          const ownBlocking = findings.slice(blockingBefore).some((f) => f.blocking);
          if (!ownBlocking && cmd?.subtype !== "AT_ValidateConstraint" && cmd?.subtype !== "AT_SetStatistics") {
            timeoutFinding(idx, subText, table, cmd?.subtype === "AT_AddConstraint" && cmd.def?.Constraint?.contype === "CONSTR_FOREIGN" ? "SHARE ROW EXCLUSIVE" : "ACCESS EXCLUSIVE", describeCmd(cmd));
          }
        });
        break;
      }
      default:
        break;
    }
  }
  return findings;
}

function describeCmd(cmd: PgNode): string {
  const map: Record<string, string> = {
    AT_AddColumn: "ADD COLUMN",
    AT_DropColumn: "DROP COLUMN",
    AT_ColumnDefault: "ALTER COLUMN ... DEFAULT",
    AT_DropNotNull: "DROP NOT NULL",
    AT_SetNotNull: "SET NOT NULL",
    AT_AddConstraint: "ADD CONSTRAINT",
    AT_DropConstraint: "DROP CONSTRAINT",
    AT_AlterColumnType: "ALTER COLUMN TYPE",
  };
  return map[cmd?.subtype] ?? "ALTER TABLE";
}

interface CmdCtx {
  idx: number;
  subText: string;
  table: string;
  tr: Tracker;
  ctx: LockContext;
  push: (f: Omit<LockFinding, "id" | "blocking">) => void;
  evidenceFor: (idx: number, table?: string) => string | undefined;
  rewroteIn: (idx: number) => string[] | null;
  hotNote: (table: string) => string;
}

function classifyAlterCmd(cmd: PgNode, c: CmdCtx) {
  if (!cmd) return;
  const { idx, subText, table, tr, ctx, push, evidenceFor, hotNote } = c;
  const base = { statementIndex: idx, statement: subText, table };
  switch (cmd.subtype) {
    case "AT_AddColumn": {
      const def = cmd.def?.ColumnDef;
      if (!def) return;
      const cons: PgNode[] = (def.constraints ?? []).map((x: PgNode) => x.Constraint);
      const typ = lastName(def.typeName?.names).toLowerCase();
      const dflt = cons.find((k) => k.contype === "CONSTR_DEFAULT");
      const notNull = def.is_not_null || cons.some((k) => k.contype === "CONSTR_NOTNULL");
      const volatile = SERIAL_TYPES.has(typ)
        ? `${typ} sequence`
        : cons.some((k) => k.contype === "CONSTR_IDENTITY")
          ? "identity sequence"
          : cons.some((k) => k.contype === "CONSTR_GENERATED")
            ? "GENERATED ... STORED expression"
            : dflt
              ? hasVolatile(dflt.raw_expr)
              : null;
      if (volatile) {
        push({
          ...base,
          rule: "ADD_COLUMN_VOLATILE_DEFAULT",
          lockMode: "ACCESS EXCLUSIVE",
          severity: "critical",
          impact: `A per-row value (${volatile}) forces PostgreSQL to rewrite ${table} under ACCESS EXCLUSIVE to fill ${def.colname} for every existing row.${hotNote(table)}`,
          remediation: "Add the column without a default, SET DEFAULT for new rows, backfill existing rows in batches, then enforce NOT NULL via a validated CHECK.",
          evidence: evidenceFor(idx, table),
        });
      } else if (notNull && !dflt) {
        push({
          ...base,
          rule: "ADD_COLUMN_NOT_NULL_NO_DEFAULT",
          lockMode: "ACCESS EXCLUSIVE",
          severity: "high",
          impact: `Adding NOT NULL column ${def.colname} without a default fails on any non-empty table (existing rows would be NULL).`,
          remediation: "Add it nullable or with a constant default, backfill, then enforce NOT NULL via CHECK ... NOT VALID + VALIDATE + SET NOT NULL.",
        });
      }
      for (const k of cons) {
        if (k.contype === "CONSTR_CHECK") {
          push({
            ...base,
            rule: "CONSTRAINT_VALIDATES_INLINE",
            lockMode: "ACCESS EXCLUSIVE",
            severity: "critical",
            impact: `The inline CHECK on ${def.colname} is validated against every row of ${table} while ACCESS EXCLUSIVE is held.${hotNote(table)}`,
            remediation: "Add the column first, then ADD CONSTRAINT ... CHECK (...) NOT VALID and VALIDATE CONSTRAINT separately.",
            evidence: evidenceFor(idx, table),
          });
        } else if (k.contype === "CONSTR_FOREIGN") {
          push({
            ...base,
            rule: "FK_VALIDATES_INLINE",
            lockMode: "SHARE ROW EXCLUSIVE",
            severity: "critical",
            impact: `The inline REFERENCES on ${def.colname} validates ${table} while holding SHARE ROW EXCLUSIVE on both tables, blocking their writes.`,
            remediation: "Add the column, then ADD CONSTRAINT ... FOREIGN KEY ... NOT VALID, VALIDATE CONSTRAINT, and index the column CONCURRENTLY.",
          });
        } else if (k.contype === "CONSTR_UNIQUE" || k.contype === "CONSTR_PRIMARY") {
          push({
            ...base,
            rule: "UNIQUE_BUILDS_INDEX",
            lockMode: "ACCESS EXCLUSIVE",
            severity: "critical",
            impact: `The inline ${k.contype === "CONSTR_PRIMARY" ? "PRIMARY KEY" : "UNIQUE"} builds an index on ${table} while ACCESS EXCLUSIVE is held.`,
            remediation: "Add the column, CREATE UNIQUE INDEX CONCURRENTLY, then ADD CONSTRAINT ... USING INDEX.",
          });
        }
      }
      return;
    }
    case "AT_AddConstraint": {
      const k = cmd.def?.Constraint;
      if (!k) return;
      if (k.contype === "CONSTR_CHECK") {
        const expr = JSON.stringify(k.raw_expr ?? {});
        const nnCol = /"NullTest"/.test(expr) && /IS_NOT_NULL/.test(expr) ? (k.raw_expr?.NullTest?.arg?.ColumnRef?.fields ?? []).map((f: PgNode) => f.String?.sval).pop() : null;
        if (k.conname && nnCol) tr.nnChecks.set(k.conname, { table, column: nnCol, validated: !k.skip_validation });
        if (!k.skip_validation) {
          push({
            ...base,
            rule: "CONSTRAINT_VALIDATES_INLINE",
            lockMode: "ACCESS EXCLUSIVE",
            severity: "critical",
            impact: `Adding CHECK ${k.conname ?? ""} scans every row of ${table} while ACCESS EXCLUSIVE is held: all reads and writes on ${table} wait for the validation.${hotNote(table)}`,
            remediation: "ADD CONSTRAINT ... NOT VALID (instant metadata change), then VALIDATE CONSTRAINT in a separate statement (SHARE UPDATE EXCLUSIVE — reads and writes continue).",
            evidence: evidenceFor(idx, table),
          });
        }
      } else if (k.contype === "CONSTR_FOREIGN") {
        const ref = relName(k.pktable);
        if (!k.skip_validation) {
          push({
            ...base,
            rule: "FK_VALIDATES_INLINE",
            lockMode: "SHARE ROW EXCLUSIVE",
            severity: "critical",
            impact: `Validating foreign key ${k.conname ?? ""} scans ${table} while holding SHARE ROW EXCLUSIVE on ${table} and ${ref}: writes to both tables are blocked.`,
            remediation: "ADD CONSTRAINT ... FOREIGN KEY ... NOT VALID, then VALIDATE CONSTRAINT separately.",
            evidence: evidenceFor(idx, table),
          });
        }
        const cols: string[] = (k.fk_attrs ?? []).map((f: PgNode) => f.String?.sval).filter(Boolean);
        const t = findTable(ctx.baseline, table);
        const indexed = t?.indexes.some((i) => cols.length && cols.every((col, j) => i.columns[j] === col));
        if (cols.length && !indexed) {
          push({
            ...base,
            rule: "FK_UNINDEXED",
            lockMode: "ROW EXCLUSIVE",
            severity: "medium",
            impact: `No index on ${table}(${cols.join(", ")}): every DELETE/UPDATE of a ${ref} key scans ${table} under lock.`,
            remediation: `CREATE INDEX CONCURRENTLY on ${table} (${cols.join(", ")}).`,
          });
        }
      } else if ((k.contype === "CONSTR_UNIQUE" || k.contype === "CONSTR_PRIMARY") && !k.indexname) {
        push({
          ...base,
          rule: "UNIQUE_BUILDS_INDEX",
          lockMode: "ACCESS EXCLUSIVE",
          severity: "critical",
          impact: `ADD CONSTRAINT ${k.contype === "CONSTR_PRIMARY" ? "PRIMARY KEY" : "UNIQUE"} builds its index while ACCESS EXCLUSIVE is held on ${table}.`,
          remediation: "CREATE UNIQUE INDEX CONCURRENTLY first, then ADD CONSTRAINT ... USING INDEX (instant).",
          evidence: evidenceFor(idx, table),
        });
      } else if (k.contype === "CONSTR_EXCLUSION") {
        push({
          ...base,
          rule: "UNIQUE_BUILDS_INDEX",
          lockMode: "ACCESS EXCLUSIVE",
          severity: "critical",
          impact: `An EXCLUDE constraint builds a GiST index on ${table} under ACCESS EXCLUSIVE.`,
          remediation: "Schedule it in a maintenance window or build a separate table and swap.",
        });
      } else if (k.contype === "CONSTR_NOTNULL" && !k.skip_validation) {
        const col = (k.keys ?? []).map((x: PgNode) => x.String?.sval).pop() ?? "column";
        if (!hasValidatedNotNull(ctx, tr, table, col)) {
          push({
            ...base,
            rule: "SET_NOT_NULL_SCAN",
            lockMode: "ACCESS EXCLUSIVE",
            severity: "high",
            impact: `Adding NOT NULL on ${col} scans all of ${table} under ACCESS EXCLUSIVE to prove there are no NULLs.`,
            remediation: `Add it NOT VALID and VALIDATE separately, or use CHECK (${col} IS NOT NULL) NOT VALID + VALIDATE before SET NOT NULL.`,
            evidence: evidenceFor(idx, table),
          });
        }
      }
      return;
    }
    case "AT_ValidateConstraint": {
      const st = tr.nnChecks.get(cmd.name);
      if (st) st.validated = true;
      return;
    }
    case "AT_SetNotNull": {
      if (!hasValidatedNotNull(ctx, tr, table, cmd.name)) {
        push({
          ...base,
          rule: "SET_NOT_NULL_SCAN",
          lockMode: "ACCESS EXCLUSIVE",
          severity: "high",
          impact: `SET NOT NULL scans all of ${table} under ACCESS EXCLUSIVE to prove ${cmd.name} has no NULLs.${hotNote(table)}`,
          remediation: `Add CHECK (${cmd.name} IS NOT NULL) NOT VALID, VALIDATE it, then SET NOT NULL (PostgreSQL 12+ skips the scan) and drop the helper constraint.`,
          evidence: evidenceFor(idx, table),
        });
      }
      return;
    }
    case "AT_AlterColumnType": {
      const def = cmd.def?.ColumnDef;
      const newType = typeNameToSql(def?.typeName);
      const t = findTable(ctx.baseline, table);
      const col = findColumn(t, cmd.name);
      const rewrites = c.rewroteIn(idx);
      const safe = col && !def?.raw_default && typeIsSafeChange(col.type, newType);
      const observedNoRewrite = rewrites !== null && rewrites.length === 0;
      if (safe || (observedNoRewrite && !def?.raw_default)) return;
      push({
        ...base,
        rule: "COLUMN_TYPE_REWRITE",
        lockMode: "ACCESS EXCLUSIVE",
        severity: "critical",
        impact: `Changing ${cmd.name}${col ? ` from ${col.type}` : ""} to ${newType} rewrites every row and rebuilds every index of ${table} under ACCESS EXCLUSIVE: the table is unavailable for reads and writes until it finishes.${hotNote(table)}`,
        remediation: `Expand/contract: add a ${newType} shadow column, sync it with a trigger, backfill in batches, validate, then swap column names in a short transaction with lock_timeout.`,
        evidence: evidenceFor(idx, table),
      });
      return;
    }
    case "AT_SetTableSpace":
    case "AT_SetLogged":
    case "AT_SetUnLogged": {
      push({
        ...base,
        rule: "TABLE_REWRITE",
        lockMode: "ACCESS EXCLUSIVE",
        severity: "critical",
        impact: `This ALTER rewrites ${table} under ACCESS EXCLUSIVE.`,
        remediation: "Avoid on live tables; build a new table and swap, or schedule a maintenance window.",
        evidence: evidenceFor(idx, table),
      });
      return;
    }
    case "AT_DropColumn": {
      push({
        ...base,
        rule: "DROP_COLUMN",
        lockMode: "ACCESS EXCLUSIVE",
        severity: "medium",
        impact: `Dropping ${cmd.name} is instant but irreversible, and running code that still reads or writes it will fail.`,
        remediation: "Ship code that stops using the column first, then drop it in a later contract migration with lock_timeout.",
      });
      return;
    }
    default:
      return;
  }
}

function hasValidatedNotNull(ctx: LockContext, tr: Tracker, table: string, col: string): boolean {
  for (const st of tr.nnChecks.values()) if (st.table === table && st.column === col && st.validated) return true;
  const t = findTable(ctx.baseline, table);
  return Boolean(t?.constraints.some((k) => k.type === "c" && k.validated && isNotNullCheck(k.def, col)));
}

export function summarizeFindings(findings: LockFinding[]) {
  return {
    blocking: findings.filter((f) => f.blocking).length,
    critical: findings.filter((f) => f.severity === "critical").length,
    high: findings.filter((f) => f.severity === "high").length,
    medium: findings.filter((f) => f.severity === "medium").length,
  };
}
