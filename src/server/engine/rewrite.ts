import { columnRef, lastName, nameList, quoteIdent, typeNameToSql, walk } from "../sql/ast";
import { alterTableParts, byteToChar, spliceText, splitStatements, tokenize, type PgNode, type SqlStatement, type Token } from "../sql/parser";
import { findColumn, findTable, type CatalogSnapshot, type TableInfo } from "./introspect";
import { castTo, cutoverRecovery, lengthPrecheck, reverseConversion } from "./type-change";

/**
 * Deterministic zero-downtime rewriter: turns a migration into expand / backfill / contract
 * phases plus a rollback script, preserving the original statement text wherever it is
 * already safe. Patterns it cannot make safe are kept verbatim and reported as unresolved,
 * so Gate 1 rejects them honestly instead of the rewriter guessing.
 */

export interface UserIndex {
  name: string;
  table: string;
  unique: boolean;
  /** CREATE INDEX CONCURRENTLY IF NOT EXISTS ... */
  sql: string;
  rollback: string;
  columns: string[];
  /** Key columns when this is a plain btree index (no predicate, no expression key); undefined otherwise. */
  plainKeys?: string[];
  original: string;
}

/** An index the rewriter adds under a new foreign key, unless a chosen index already leads with the same columns. */
export interface FkIndex {
  name: string;
  /** Qualified table name. */
  table: string;
  tableName: string;
  columns: string[];
  sql: string;
  rollback: string;
}

export interface MigrationPlan {
  /** Read-only checks that run before anything else and stop the migration. */
  prechecks: string[];
  metaExpand: string[];
  cicExpand: string[];
  backfill: string[];
  validate: string[];
  notNull: string[];
  dropMeta: string[];
  swaps: string[][];
  dropIndexes: string[];
  rollbackIndexes: string[];
  /** Index drops that must follow the schema revert: a unique index cannot be dropped while its constraint exists. */
  rollbackIndexesAfter: string[];
  rollbackMeta: string[][];
  /** Per swapped column: recovers what was written after the cutover, before anything is dropped. */
  rollbackPrepare: string[][];
  rollbackSwaps: string[][];
  analyzeTables: Set<string>;
  notes: string[];
  unresolved: string[];
  irreversible: string[];
  userIndexes: UserIndex[];
  fkIndexes: FkIndex[];
  /** table → columns whose physical column changes in a swap (indexes on them go after the swap). */
  swapped: Map<string, Set<string>>;
  /** table → column → shadow name, while the swap is pending. */
  shadows: Map<string, Map<string, string>>;
  /** What Gate 1 needs to replay writes that land between the swap and a rollback. */
  cutovers: Cutover[];
}

export interface Cutover {
  /** Qualified table name. */
  table: string;
  column: string;
  legacy: string;
  /** The migration's conversion of `column` (holding the old type again), cast to the new type. */
  converted: string;
  /** False when rows written after the cutover cannot be converted back. */
  reversible: boolean;
}

function oneLine(s: string) {
  return s.replace(/\s+/g, " ").trim();
}

function relName(rv: PgNode): string {
  if (!rv) return "";
  return rv.schemaname && rv.schemaname !== "public" ? `${rv.schemaname}.${rv.relname}` : rv.relname;
}

function q(name: string) {
  return name.includes(".") ? name.split(".").map(quoteIdent).join(".") : quoteIdent(name);
}

function shortName(parts: string[], suffix: string) {
  const base = `${parts.join("_")}_${suffix}`.replace(/[^a-zA-Z0-9_]/g, "_");
  return base.length > 63 ? base.slice(0, 63) : base;
}

const FK_ACTION: Record<string, string> = { a: "NO ACTION", r: "RESTRICT", c: "CASCADE", n: "SET NULL", d: "SET DEFAULT" };

/**
 * Replaces every reference to column `from` in an expression, with or without the table name in
 * front. References are taken from the parse tree: a type, function or string that merely spells
 * the same (`date::date`) stays as it is.
 */
export async function renameIdentifier(text: string, from: string, to: string): Promise<string> {
  const lead = "SELECT ";
  const sql = lead + text;
  const [stmt] = await splitStatements(sql, "Expression");
  /** Character offset → number of name parts (`t.c` has two). */
  const refs = new Map<number, number>();
  walk(stmt.node, (type, ref) => {
    if (type === "ColumnRef" && columnRef(ref)?.column === from) refs.set(byteToChar(sql, ref.location ?? 0), ref.fields.length);
  });
  const toks = await tokenize(sql);
  const edits = toks.flatMap((t, i) => {
    const parts = refs.get(t.start);
    return parts ? [{ start: t.start, end: toks[i + 2 * (parts - 1)].end, replacement: to }] : [];
  });
  return spliceText(sql, edits).slice(lead.length);
}

/** Text of the balanced parenthesised group starting at token index `open`. */
function parenGroup(text: string, toks: Token[], open: number): { inner: string; close: number } | null {
  if (toks[open]?.text !== "(") return null;
  let depth = 0;
  for (let i = open; i < toks.length; i++) {
    if (toks[i].text === "(") depth++;
    else if (toks[i].text === ")") {
      depth--;
      if (depth === 0) return { inner: text.slice(toks[open].end, toks[i].start), close: i };
    }
  }
  return null;
}

function exprColumns(n: PgNode): string[] {
  const out = new Set<string>();
  const visit = (x: PgNode) => {
    if (!x || typeof x !== "object") return;
    if (Array.isArray(x)) return x.forEach(visit);
    for (const [k, v] of Object.entries(x)) {
      if (k === "ColumnRef") {
        const c = columnRef(v);
        if (c && c.column !== "*") out.add(c.column);
      } else if (v && typeof v === "object") visit(v);
    }
  };
  visit(n);
  return [...out];
}

export function emptyPlan(): MigrationPlan {
  return {
    prechecks: [],
    metaExpand: [],
    cicExpand: [],
    backfill: [],
    validate: [],
    notNull: [],
    dropMeta: [],
    swaps: [],
    dropIndexes: [],
    rollbackIndexes: [],
    rollbackIndexesAfter: [],
    rollbackMeta: [],
    rollbackPrepare: [],
    rollbackSwaps: [],
    analyzeTables: new Set(),
    notes: [],
    unresolved: [],
    irreversible: [],
    userIndexes: [],
    fkIndexes: [],
    swapped: new Map(),
    shadows: new Map(),
    cutovers: [],
  };
}

interface Ctx {
  baseline: CatalogSnapshot;
  plan: MigrationPlan;
  created: Set<string>;
}

async function toConcurrentIndex(s: SqlStatement, table: string, ctx: Ctx): Promise<UserIndex> {
  const n = s.node;
  const toks = await tokenize(s.text);
  const iIdx = toks.findIndex((t) => t.keyword === "INDEX");
  const cols: string[] = (n.indexParams ?? []).map((p: PgNode) => p.IndexElem?.name ?? "expr");
  const plain = !n.whereClause && (!n.accessMethod || n.accessMethod === "btree") && (n.indexParams ?? []).every((p: PgNode) => p.IndexElem?.name);
  let name: string = n.idxname;
  let insertAt = toks[iIdx].end;
  let insertion = "";
  let k = iIdx + 1;
  if (toks[k]?.keyword === "CONCURRENTLY") {
    insertAt = toks[k].end;
    k++;
  } else {
    insertion += " CONCURRENTLY";
  }
  const hasIne = toks[k]?.keyword === "IF";
  if (!name) {
    const tname = table.split(".").pop()!;
    name = shortName([tname, ...cols], "idx");
    insertion += ` IF NOT EXISTS ${quoteIdent(name)}`;
  } else if (!hasIne) {
    insertion += " IF NOT EXISTS";
  }
  const sql = s.text.slice(0, insertAt) + insertion + s.text.slice(insertAt);
  const schema = table.includes(".") ? `${q(table.split(".")[0])}.` : "";
  return {
    name,
    table,
    unique: Boolean(n.unique),
    sql,
    rollback: `DROP INDEX CONCURRENTLY IF EXISTS ${schema}${quoteIdent(name)}`,
    columns: cols,
    plainKeys: plain ? cols : undefined,
    original: oneLine(s.text),
  };
}

function kept(ctx: Ctx, sql: string, reason?: string) {
  ctx.plan.metaExpand.push(sql);
  if (reason) ctx.plan.unresolved.push(`${oneLine(sql).slice(0, 160)} — ${reason}`);
}

async function rewriteAlter(s: SqlStatement, ctx: Ctx) {
  const n = s.node;
  const table = relName(n.relation);
  const t = findTable(ctx.baseline, table);
  const tq = q(table);
  if (!t || ctx.created.has(table)) {
    ctx.plan.metaExpand.push(s.text);
    return;
  }
  const parts = await alterTableParts(s.text);
  const cmds: PgNode[] = (n.cmds ?? []).map((c: PgNode) => c.AlterTableCmd);
  if (!parts || parts.parts.length !== cmds.length) {
    kept(ctx, s.text, "could not split ALTER TABLE subcommands");
    return;
  }
  const head = `ALTER TABLE ${tq}`;
  for (let i = 0; i < cmds.length; i++) {
    const cmd = cmds[i];
    const part = parts.parts[i];
    const sub = `${head} ${part}`;
    switch (cmd?.subtype) {
      case "AT_AddColumn":
        await addColumn(cmd, part, t, ctx);
        break;
      case "AT_AddConstraint":
        await addConstraint(cmd, part, t, ctx);
        break;
      case "AT_ValidateConstraint":
        ctx.plan.validate.push(sub);
        break;
      case "AT_SetNotNull":
        setNotNull(cmd.name, t, ctx);
        break;
      case "AT_AlterColumnType":
        await alterType(cmd, part, t, ctx);
        break;
      case "AT_DropColumn": {
        ctx.plan.dropMeta.push(sub);
        ctx.plan.irreversible.push(`column ${t.name}.${cmd.name} (dropped)`);
        ctx.plan.rollbackMeta.push([`-- Irreversible: column ${t.name}.${cmd.name} was dropped; restore it from a backup if needed.`]);
        break;
      }
      case "AT_DropNotNull": {
        ctx.plan.metaExpand.push(sub);
        const col = findColumn(t, cmd.name);
        if (col?.notNull) ctx.plan.rollbackMeta.push([`${head} ALTER COLUMN ${quoteIdent(cmd.name)} SET NOT NULL`]);
        break;
      }
      case "AT_ColumnDefault": {
        ctx.plan.metaExpand.push(sub);
        const col = findColumn(t, cmd.name);
        ctx.plan.rollbackMeta.push([
          col?.defaultExpr
            ? `${head} ALTER COLUMN ${quoteIdent(cmd.name)} SET DEFAULT ${col.defaultExpr}`
            : `${head} ALTER COLUMN ${quoteIdent(cmd.name)} DROP DEFAULT`,
        ]);
        break;
      }
      case "AT_DropConstraint": {
        ctx.plan.metaExpand.push(sub);
        const con = t.constraints.find((c) => c.name === cmd.name);
        if (con && (con.type === "c" || con.type === "f")) {
          ctx.plan.rollbackMeta.push([
            `${head} ADD CONSTRAINT ${quoteIdent(con.name)} ${con.def}${/NOT VALID$/i.test(con.def) ? "" : " NOT VALID"}`,
            `${head} VALIDATE CONSTRAINT ${quoteIdent(con.name)}`,
          ]);
        } else if (con) {
          ctx.plan.rollbackMeta.push([`-- Re-create constraint ${con.name}: ${con.def}`]);
        }
        break;
      }
      case "AT_SetStatistics":
      case "AT_SetRelOptions":
      case "AT_ResetRelOptions":
      case "AT_SetStorage":
      case "AT_EnableTrig":
      case "AT_DisableTrig":
      case "AT_ReplicaIdentity":
        ctx.plan.metaExpand.push(sub);
        break;
      default:
        kept(ctx, sub, `no zero-downtime rewrite for ${String(cmd?.subtype ?? "this subcommand").replace("AT_", "")}`);
    }
  }
}

const COL_STOP = new Set(["DEFAULT", "NOT", "NULL", "CHECK", "REFERENCES", "UNIQUE", "PRIMARY", "CONSTRAINT", "COLLATE", "GENERATED"]);

async function addColumn(cmd: PgNode, part: string, t: TableInfo, ctx: Ctx) {
  const def = cmd.def?.ColumnDef;
  const tq = t.qualified;
  const head = `ALTER TABLE ${tq}`;
  const col: string = def.colname;
  const cons: PgNode[] = (def.constraints ?? []).map((x: PgNode) => x.Constraint);
  const typ = lastName(def.typeName?.names).toLowerCase();
  const dflt = cons.find((k) => k.contype === "CONSTR_DEFAULT");
  const notNull = def.is_not_null || cons.some((k) => k.contype === "CONSTR_NOTNULL");
  const toks = await tokenize(part);
  const colTok = toks.findIndex((x) => (x.text.startsWith('"') ? x.text.slice(1, -1) : x.text.toLowerCase()) === col);
  let typeEnd = colTok + 1;
  let depth = 0;
  while (typeEnd < toks.length) {
    const x = toks[typeEnd];
    if (x.text === "(") depth++;
    if (x.text === ")") depth--;
    if (depth === 0 && COL_STOP.has(x.keyword)) break;
    typeEnd++;
  }
  const typeText = colTok >= 0 && toks[colTok + 1] ? part.slice(toks[colTok + 1].start, toks[typeEnd - 1]?.end ?? part.length).trim() : typeNameToSql(def.typeName);
  const ine = /\bIF\s+NOT\s+EXISTS\b/i.test(part) ? "IF NOT EXISTS " : "";
  ctx.plan.rollbackMeta.push([`${head} DROP COLUMN IF EXISTS ${quoteIdent(col)}`]);
  ctx.plan.analyzeTables.add(tq);

  // Default expression text (tokens after DEFAULT up to the next column-constraint keyword).
  let defaultText: string | null = null;
  const dIdx = toks.findIndex((x) => x.keyword === "DEFAULT");
  if (dIdx >= 0) {
    let e = dIdx + 1;
    let d = 0;
    if (toks[e]?.keyword === "NULL") defaultText = "NULL";
    else {
      while (e < toks.length) {
        const x = toks[e];
        if (x.text === "(") d++;
        if (x.text === ")") d--;
        if (d === 0 && COL_STOP.has(x.keyword) && e > dIdx + 1) break;
        e++;
      }
      defaultText = part.slice(toks[dIdx + 1].start, toks[e - 1].end).trim();
    }
  }
  const volatileDefault = dflt && JSON.stringify(dflt.raw_expr ?? {}).match(/"sval":"(random|gen_random_uuid|uuid_generate_v[14]|clock_timestamp|timeofday|nextval|uuidv4|uuidv7)"/);
  const serial = ["serial", "bigserial", "smallserial", "serial2", "serial4", "serial8"].includes(typ);
  const generated = cons.some((k) => k.contype === "CONSTR_GENERATED" || k.contype === "CONSTR_IDENTITY");
  const inline = cons.filter((k) => ["CONSTR_CHECK", "CONSTR_FOREIGN", "CONSTR_UNIQUE", "CONSTR_PRIMARY"].includes(k.contype));

  if (serial || generated) {
    kept(ctx, `${head} ${part}`, "adding a sequence/identity/generated column rewrites the table; needs a manual backfill plan");
    return;
  }
  if (notNull && !dflt) {
    kept(ctx, `${head} ${part}`, "NOT NULL without a default fails on non-empty tables; supply a default or backfill value");
    return;
  }
  if (volatileDefault && defaultText) {
    ctx.plan.metaExpand.push(`${head} ADD COLUMN ${ine}${quoteIdent(col)} ${typeText}`);
    ctx.plan.metaExpand.push(`${head} ALTER COLUMN ${quoteIdent(col)} SET DEFAULT ${defaultText}`);
    ctx.plan.backfill.push(batchedUpdate(t, `${quoteIdent(col)} = ${defaultText}`, `${quoteIdent(col)} IS NULL`));
    if (notNull) setNotNull(col, t, ctx, true);
    ctx.plan.notes.push(`${t.name}.${col}: volatile default split into ADD COLUMN + SET DEFAULT + batched backfill (no table rewrite).`);
  } else {
    const nn = notNull ? " NOT NULL" : "";
    const dd = defaultText ? ` DEFAULT ${defaultText}` : "";
    ctx.plan.metaExpand.push(
      inline.length ? `${head} ADD COLUMN ${ine}${quoteIdent(col)} ${typeText}${dd}${nn}` : `${head} ${part}`
    );
  }
  for (const k of inline) {
    if (k.contype === "CONSTR_CHECK") {
      const cIdx = toks.findIndex((x) => x.keyword === "CHECK");
      const grp = cIdx >= 0 ? parenGroup(part, toks, cIdx + 1) : null;
      if (!grp) {
        kept(ctx, `${head} ${part}`, "could not extract inline CHECK expression");
        continue;
      }
      const name = k.conname ?? shortName([t.name, col], "check");
      await checkNotValid(t, name, grp.inner, ctx);
    } else if (k.contype === "CONSTR_FOREIGN") {
      const ref = relName(k.pktable);
      const pk: string[] = (k.pk_attrs ?? []).map((x: PgNode) => x.String?.sval);
      const name = k.conname ?? shortName([t.name, col], "fkey");
      const del = k.fk_del_action && k.fk_del_action !== "a" ? ` ON DELETE ${FK_ACTION[k.fk_del_action]}` : "";
      const upd = k.fk_upd_action && k.fk_upd_action !== "a" ? ` ON UPDATE ${FK_ACTION[k.fk_upd_action]}` : "";
      const refSql = `REFERENCES ${q(ref)}${pk.length ? ` (${pk.map(quoteIdent).join(", ")})` : ""}${del}${upd}`;
      foreignKeyNotValid(t, name, [col], refSql, ctx);
    } else if (k.contype === "CONSTR_UNIQUE") {
      uniqueViaIndex(t, k.conname ?? shortName([t.name, col], "key"), [col], "UNIQUE", ctx);
    } else {
      kept(ctx, `${head} ADD PRIMARY KEY (${quoteIdent(col)})`, "primary key on a new column needs a manual plan");
    }
  }
}

async function checkNotValid(t: TableInfo, name: string, expr: string, ctx: Ctx) {
  const head = `ALTER TABLE ${t.qualified}`;
  let e = expr;
  for (const [col, shadow] of ctx.plan.shadows.get(t.qualified) ?? []) e = await renameIdentifier(e, col, shadow);
  ctx.plan.metaExpand.push(`${head} ADD CONSTRAINT ${quoteIdent(name)} CHECK (${e.trim()}) NOT VALID`);
  ctx.plan.validate.push(`${head} VALIDATE CONSTRAINT ${quoteIdent(name)}`);
  ctx.plan.rollbackMeta.push([`${head} DROP CONSTRAINT IF EXISTS ${quoteIdent(name)}`]);
}

function foreignKeyNotValid(t: TableInfo, name: string, cols: string[], refSql: string, ctx: Ctx) {
  const head = `ALTER TABLE ${t.qualified}`;
  ctx.plan.metaExpand.push(`${head} ADD CONSTRAINT ${quoteIdent(name)} FOREIGN KEY (${cols.map(quoteIdent).join(", ")}) ${refSql} NOT VALID`);
  ctx.plan.validate.push(`${head} VALIDATE CONSTRAINT ${quoteIdent(name)}`);
  ctx.plan.rollbackMeta.push([`${head} DROP CONSTRAINT IF EXISTS ${quoteIdent(name)}`]);
  const indexed = t.indexes.some((i) => i.valid && i.method === "btree" && !i.predicate && cols.every((c, j) => i.columns[j] === c));
  if (!indexed && !ctx.plan.fkIndexes.some((f) => f.table === t.qualified && f.columns.join(",") === cols.join(","))) {
    // Whether this index is needed is decided when the patch is assembled: an index the migration
    // creates itself (or one the optimizer picks) that leads with the same columns already serves it.
    const idx = shortName([t.name, ...cols], "idx");
    ctx.plan.fkIndexes.push({
      name: idx,
      table: t.qualified,
      tableName: t.name,
      columns: cols,
      sql: `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${quoteIdent(idx)} ON ${t.qualified} (${cols.map(quoteIdent).join(", ")})`,
      rollback: `DROP INDEX CONCURRENTLY IF EXISTS ${quoteIdent(idx)}`,
    });
  }
}

function uniqueViaIndex(t: TableInfo, name: string, cols: string[], kind: "UNIQUE" | "PRIMARY KEY", ctx: Ctx) {
  const head = `ALTER TABLE ${t.qualified}`;
  ctx.plan.cicExpand.push(`CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ${quoteIdent(name)} ON ${t.qualified} (${cols.map(quoteIdent).join(", ")})`);
  ctx.plan.validate.push(`${head} ADD CONSTRAINT ${quoteIdent(name)} ${kind} USING INDEX ${quoteIdent(name)}`);
  // Dropping the constraint drops its index. The explicit DROP INDEX only matters when the rollback
  // runs before the constraint was attached, and it has to come after the constraint is gone.
  ctx.plan.rollbackMeta.push([`${head} DROP CONSTRAINT IF EXISTS ${quoteIdent(name)}`]);
  ctx.plan.rollbackIndexesAfter.push(`DROP INDEX CONCURRENTLY IF EXISTS ${quoteIdent(name)}`);
}

async function addConstraint(cmd: PgNode, part: string, t: TableInfo, ctx: Ctx) {
  const k = cmd.def?.Constraint;
  const head = `ALTER TABLE ${t.qualified}`;
  if (!k) {
    kept(ctx, `${head} ${part}`);
    return;
  }
  const toks = await tokenize(part);
  if (k.contype === "CONSTR_CHECK") {
    const cIdx = toks.findIndex((x) => x.keyword === "CHECK");
    const grp = cIdx >= 0 ? parenGroup(part, toks, cIdx + 1) : null;
    if (!grp) return kept(ctx, `${head} ${part}`, "could not extract CHECK expression");
    if (k.skip_validation) {
      ctx.plan.metaExpand.push(`${head} ${part}`);
      ctx.plan.rollbackMeta.push([`${head} DROP CONSTRAINT IF EXISTS ${quoteIdent(k.conname ?? shortName([t.name], "check"))}`]);
      return;
    }
    const cols = exprColumns(k.raw_expr);
    const name = k.conname ?? (cols.length === 1 ? shortName([t.name, cols[0]], "check") : shortName([t.name], "check"));
    await checkNotValid(t, name, grp.inner, ctx);
    return;
  }
  if (k.contype === "CONSTR_FOREIGN") {
    const cols: string[] = (k.fk_attrs ?? []).map((x: PgNode) => x.String?.sval);
    const name = k.conname ?? shortName([t.name, ...cols], "fkey");
    if (k.skip_validation) {
      ctx.plan.metaExpand.push(`${head} ${part}`);
      ctx.plan.rollbackMeta.push([`${head} DROP CONSTRAINT IF EXISTS ${quoteIdent(name)}`]);
      return;
    }
    const rIdx = toks.findIndex((x) => x.keyword === "REFERENCES");
    let refSql = rIdx >= 0 ? part.slice(toks[rIdx].start).trim() : "";
    refSql = refSql.replace(/\s+NOT\s+VALID\s*$/i, "");
    if (!refSql) return kept(ctx, `${head} ${part}`, "could not extract REFERENCES clause");
    foreignKeyNotValid(t, name, cols, refSql, ctx);
    return;
  }
  if ((k.contype === "CONSTR_UNIQUE" || k.contype === "CONSTR_PRIMARY") && !k.indexname) {
    const cols: string[] = (k.keys ?? []).map((x: PgNode) => x.String?.sval);
    if (k.including?.length || k.where_clause || k.deferrable || k.options?.length) {
      return kept(ctx, `${head} ${part}`, "UNIQUE with INCLUDE/WHERE/DEFERRABLE needs a manual plan");
    }
    if (k.contype === "CONSTR_PRIMARY") {
      const allNotNull = cols.every((c) => findColumn(t, c)?.notNull);
      if (!allNotNull) return kept(ctx, `${head} ${part}`, "primary key on nullable columns needs NOT NULL first");
    }
    const name = k.conname ?? shortName([t.name, ...cols], k.contype === "CONSTR_PRIMARY" ? "pkey" : "key");
    uniqueViaIndex(t, name, cols, k.contype === "CONSTR_PRIMARY" ? "PRIMARY KEY" : "UNIQUE", ctx);
    return;
  }
  ctx.plan.metaExpand.push(`${head} ${part}`);
  if (k.conname) ctx.plan.rollbackMeta.push([`${head} DROP CONSTRAINT IF EXISTS ${quoteIdent(k.conname)}`]);
}

function setNotNull(col: string, t: TableInfo, ctx: Ctx, newColumn = false) {
  const head = `ALTER TABLE ${t.qualified}`;
  const existing = findColumn(t, col);
  if (existing?.notNull && !newColumn) return;
  const helper = shortName(["sp", t.name, col], "not_null");
  // Added after the backfill, not in the expand phase: NOT VALID is still enforced on every
  // update, so any UPDATE of a row that is not filled yet would fail.
  ctx.plan.validate.push(`${head} ADD CONSTRAINT ${quoteIdent(helper)} CHECK (${quoteIdent(col)} IS NOT NULL) NOT VALID`);
  ctx.plan.validate.push(`${head} VALIDATE CONSTRAINT ${quoteIdent(helper)}`);
  ctx.plan.notNull.push(`${head} ALTER COLUMN ${quoteIdent(col)} SET NOT NULL`);
  ctx.plan.notNull.push(`${head} DROP CONSTRAINT ${quoteIdent(helper)}`);
  if (!newColumn) {
    ctx.plan.rollbackMeta.push([`${head} ALTER COLUMN ${quoteIdent(col)} DROP NOT NULL`, `${head} DROP CONSTRAINT IF EXISTS ${quoteIdent(helper)}`]);
  }
}

function singleIntPk(t: TableInfo): string | null {
  const pk = t.constraints.find((c) => c.type === "p");
  if (!pk || pk.columns.length !== 1) return null;
  const col = findColumn(t, pk.columns[0]);
  return col && ["int2", "int4", "int8"].includes(col.baseType) ? col.name : null;
}

/** Batched backfill: a DO block that commits every 5,000 primary-key values (single UPDATE if no integer PK). */
export function batchedUpdate(t: TableInfo, setSql: string, whereSql: string): string {
  const pk = singleIntPk(t);
  if (!pk) return `UPDATE ${t.qualified} SET ${setSql} WHERE ${whereSql}`;
  const p = quoteIdent(pk);
  return [
    `DO $$`,
    `DECLARE`,
    `  lo bigint;`,
    `  hi bigint;`,
    `BEGIN`,
    `  SELECT min(${p}), max(${p}) INTO lo, hi FROM ${t.qualified};`,
    `  WHILE lo <= hi LOOP`,
    `    UPDATE ${t.qualified} SET ${setSql}`,
    `     WHERE ${p} >= lo AND ${p} < lo + 5000 AND (${whereSql});`,
    `    COMMIT;`,
    `    lo := lo + 5000;`,
    `  END LOOP;`,
    `END $$`,
  ].join("\n");
}

async function alterType(cmd: PgNode, part: string, t: TableInfo, ctx: Ctx) {
  const head = `ALTER TABLE ${t.qualified}`;
  const colName: string = cmd.name;
  const col = findColumn(t, colName);
  const def = cmd.def?.ColumnDef;
  const newType = typeNameToSql(def?.typeName);
  const toks = await tokenize(part);
  const uIdx = toks.findIndex((x) => x.keyword === "USING");
  const usingText = uIdx >= 0 ? part.slice(toks[uIdx + 1].start).trim() : null;
  // Type text exactly as written (between TYPE and USING/end).
  const tIdx = toks.findIndex((x) => x.keyword === "TYPE");
  const typeText = tIdx >= 0 ? part.slice(toks[tIdx + 1].start, uIdx >= 0 ? toks[uIdx].start : part.length).trim() : newType;
  if (!col) return kept(ctx, `${head} ${part}`, "column not found in the baseline schema");

  const sameFamily = (() => {
    const o = col.type.toLowerCase();
    const nn = newType.toLowerCase();
    if (o === nn) return true;
    const vc = /^(character varying|varchar)(\((\d+)\))?$/;
    const ov = vc.exec(o);
    const nv = vc.exec(nn);
    if ((ov || o === "text") && (nn === "text" || (nv && !nv[3]))) return true;
    if (ov?.[3] && nv?.[3] && Number(nv[3]) >= Number(ov[3])) return true;
    const num = /^numeric(\((\d+),\s*(\d+)\))?$/;
    const on = num.exec(o);
    const nnum = num.exec(nn);
    return Boolean(on && nnum && (!nnum[1] || (on[1] && Number(nnum[2]) >= Number(on[2]) && nnum[3] === on[3])));
  })();
  if (sameFamily && !usingText) {
    ctx.plan.metaExpand.push(`${head} ${part}`);
    ctx.plan.rollbackMeta.push([`${head} ALTER COLUMN ${quoteIdent(colName)} TYPE ${col.type}`]);
    ctx.plan.notes.push(`${t.name}.${colName}: ${col.type} → ${newType} is binary-compatible (no rewrite); kept with lock_timeout.`);
    return;
  }

  const indexed = t.indexes.some((i) => i.columns.includes(colName) || i.include.includes(colName) || (i.predicate ?? "").includes(colName));
  const constrained = t.constraints.some((c) => c.type !== "n" && c.columns.includes(colName));
  const referencedByFk = ctx.baseline.tables.some((o) => o.constraints.some((c) => c.type === "f" && c.refTable?.replace(/"/g, "").split(".").pop() === t.name && (c.refColumns ?? []).includes(colName)));
  const viewsUse = ctx.baseline.views.some((v) => v.def.includes(t.name));
  if (indexed || constrained || referencedByFk || viewsUse || col.defaultExpr || col.identity || col.generated) {
    return kept(ctx, `${head} ${part}`, `cannot shadow-swap ${colName}: it has dependent indexes, constraints, defaults or views`);
  }

  // The sync trigger and the rollback follow this one column. With a second column in the formula,
  // a later change to that one could not be told apart from a change to this one.
  const others = exprColumns(def?.raw_default).filter((c) => c !== colName);
  if (others.length || JSON.stringify(def?.raw_default ?? null).includes("A_Star")) {
    return kept(ctx, `${head} ${part}`, `cannot shadow-swap ${colName}: its USING expression also reads ${others.join(", ") || "the whole row"}`);
  }

  const shadow = shortName([colName], "new");
  const legacy = shortName([colName], "old");
  const fn = shortName(["sp_sync", t.name, colName], "fn");
  const trg = shortName(["sp_sync", t.name, colName], "trg");
  // Without USING the value is assigned, not cast: like the ALTER it replaces, an assignment
  // refuses a value that is too long, where an explicit cast would cut it.
  const conv = usingText ?? quoteIdent(colName);
  const convNew = await renameIdentifier(conv, colName, `NEW.${quoteIdent(colName)}`);
  const helper = shortName(["sp", t.name, shadow], "not_null");
  const rbHelper = shortName(["sp_rb", t.name, colName], "not_null");

  if (!ctx.plan.shadows.has(t.qualified)) ctx.plan.shadows.set(t.qualified, new Map());
  ctx.plan.shadows.get(t.qualified)!.set(colName, shadow);
  if (!ctx.plan.swapped.has(t.qualified)) ctx.plan.swapped.set(t.qualified, new Set());
  ctx.plan.swapped.get(t.qualified)!.add(colName);
  ctx.plan.analyzeTables.add(t.qualified);

  ctx.plan.metaExpand.push(`${head} ADD COLUMN IF NOT EXISTS ${quoteIdent(shadow)} ${typeText}`);
  ctx.plan.metaExpand.push(
    `CREATE OR REPLACE FUNCTION ${quoteIdent(fn)}() RETURNS trigger LANGUAGE plpgsql AS $$\nBEGIN\n  NEW.${quoteIdent(shadow)} := ${convNew};\n  RETURN NEW;\nEND\n$$`
  );
  ctx.plan.metaExpand.push(
    `CREATE TRIGGER ${quoteIdent(trg)} BEFORE INSERT OR UPDATE OF ${quoteIdent(colName)} ON ${t.qualified} FOR EACH ROW EXECUTE FUNCTION ${quoteIdent(fn)}()`
  );
  ctx.plan.backfill.push(batchedUpdate(t, `${quoteIdent(shadow)} = ${conv}`, `${quoteIdent(shadow)} IS NULL AND ${quoteIdent(colName)} IS NOT NULL`));
  if (col.notNull) {
    // Only after the backfill: NOT VALID is still enforced on every update, so before it any
    // UPDATE of a row that has no shadow value yet would fail.
    ctx.plan.validate.push(`${head} ADD CONSTRAINT ${quoteIdent(helper)} CHECK (${quoteIdent(shadow)} IS NOT NULL) NOT VALID`);
    ctx.plan.validate.push(`${head} VALIDATE CONSTRAINT ${quoteIdent(helper)}`);
  }

  const swap = [`BEGIN`, `SET LOCAL lock_timeout = '2s'`];
  if (col.notNull) {
    swap.push(`${head} ALTER COLUMN ${quoteIdent(shadow)} SET NOT NULL`);
    swap.push(`${head} DROP CONSTRAINT ${quoteIdent(helper)}`);
  }
  swap.push(`DROP TRIGGER ${quoteIdent(trg)} ON ${t.qualified}`);
  swap.push(`DROP FUNCTION ${quoteIdent(fn)}()`);
  if (col.notNull) swap.push(`${head} ALTER COLUMN ${quoteIdent(colName)} DROP NOT NULL`);
  swap.push(`${head} RENAME COLUMN ${quoteIdent(colName)} TO ${quoteIdent(legacy)}`);
  swap.push(`${head} RENAME COLUMN ${quoteIdent(shadow)} TO ${quoteIdent(colName)}`);
  swap.push(`COMMIT`);
  ctx.plan.swaps.push(swap);

  const reverse = reverseConversion(def?.raw_default, colName, col.type, newType);
  const recovery = await cutoverRecovery({
    table: t,
    column: colName,
    legacy,
    oldType: col.type,
    newType,
    notNull: col.notNull,
    forward: (ref) => renameIdentifier(conv, colName, ref),
    reverse,
    fn: shortName(["sp_rb", t.name, colName], "fn"),
    trigger: shortName(["sp_rb", t.name, colName], "trg"),
    backfill: (setSql, whereSql) => batchedUpdate(t, setSql, whereSql),
  });
  ctx.plan.rollbackPrepare.push(recovery.prepare);
  ctx.plan.cutovers.push({ table: t.qualified, column: colName, legacy, converted: castTo(conv, newType), reversible: reverse !== null });

  const back = [
    `SET lock_timeout = '2s'`,
    `${head} ADD CONSTRAINT ${quoteIdent(rbHelper)} CHECK (${recovery.guard}) NOT VALID`,
    `${head} VALIDATE CONSTRAINT ${quoteIdent(rbHelper)}`,
    `RESET lock_timeout`,
    `BEGIN`,
    `SET LOCAL lock_timeout = '2s'`,
    ...recovery.cleanup,
  ];
  back.push(`${head} RENAME COLUMN ${quoteIdent(colName)} TO ${quoteIdent(shadow)}`);
  back.push(`${head} RENAME COLUMN ${quoteIdent(legacy)} TO ${quoteIdent(colName)}`);
  if (col.notNull) back.push(`${head} ALTER COLUMN ${quoteIdent(colName)} SET NOT NULL`);
  back.push(`${head} DROP CONSTRAINT ${quoteIdent(rbHelper)}`);
  back.push(`${head} DROP COLUMN ${quoteIdent(shadow)}`);
  back.push(`COMMIT`);
  ctx.plan.rollbackSwaps.push(back);
  ctx.plan.notes.push(
    `${t.name}.${colName}: ${col.type} → ${newType} done as expand/backfill/contract — shadow column ${shadow} kept in sync by trigger ${trg}, batched backfill, then an instant rename swap. The original values stay in ${legacy}; ${
      reverse
        ? `the rollback converts rows written after the swap back to ${col.type}, and stops before the swap back if one does not fit.`
        : `the conversion has no known reverse, so the rollback stops instead of losing rows written after the swap.`
    }`
  );
  if (!reverse) ctx.plan.irreversible.push(`values written to ${t.name}.${colName} after the column swap (the conversion has no known reverse)`);

  const precheck = usingText ? null : lengthPrecheck(t, colName, newType);
  if (precheck) {
    ctx.plan.prechecks.push(precheck);
    ctx.plan.notes.push(`${t.name}.${colName}: a check runs first and stops the migration if a value is too long for ${newType}, as the ALTER would; nothing is cut.`);
  }
}

/** Builds the deterministic migration plan for a parsed migration. */
export async function planMigration(stmts: SqlStatement[], baseline: CatalogSnapshot): Promise<MigrationPlan> {
  const ctx: Ctx = { baseline, plan: emptyPlan(), created: new Set() };
  for (const s of stmts) {
    const n = s.node;
    switch (s.kind) {
      case "TransactionStmt":
        ctx.plan.notes.push("Removed the explicit transaction wrapper: each phase manages its own short transactions (CONCURRENTLY cannot run inside one).");
        break;
      case "VariableSetStmt": {
        const name = String(n.name ?? "").toLowerCase();
        if (["lock_timeout", "statement_timeout"].includes(name)) break;
        ctx.plan.metaExpand.push(s.text);
        break;
      }
      case "CreateStmt": {
        const table = relName(n.relation);
        ctx.created.add(table);
        ctx.plan.metaExpand.push(s.text);
        ctx.plan.rollbackMeta.push([`DROP TABLE IF EXISTS ${q(table)}`]);
        break;
      }
      case "IndexStmt": {
        const table = relName(n.relation);
        if (ctx.created.has(table) || !findTable(baseline, table)) {
          ctx.plan.metaExpand.push(s.text);
          break;
        }
        ctx.plan.userIndexes.push(await toConcurrentIndex(s, table, ctx));
        break;
      }
      case "DropStmt": {
        if (n.removeType === "OBJECT_INDEX" && n.behavior !== "DROP_CASCADE") {
          for (const o of n.objects ?? []) {
            const names = nameList(o.List?.items ?? []);
            const qualified = names.map(quoteIdent).join(".");
            ctx.plan.dropIndexes.push(`DROP INDEX CONCURRENTLY IF EXISTS ${qualified}`);
            const idx = baseline.tables.flatMap((t) => t.indexes).find((i) => i.name === names[names.length - 1]);
            if (idx) {
              ctx.plan.rollbackIndexes.push(idx.def.replace(/^CREATE (UNIQUE )?INDEX /i, (m) => `${m}CONCURRENTLY IF NOT EXISTS `));
            }
          }
        } else {
          ctx.plan.dropMeta.push(s.text);
          if (n.removeType === "OBJECT_TABLE") {
            ctx.plan.irreversible.push(`table ${(n.objects ?? []).map((o: PgNode) => nameList(o.List?.items ?? []).join(".")).join(", ")} (dropped)`);
            ctx.plan.rollbackMeta.push([`-- Irreversible: ${oneLine(s.text)} — restore from a backup if needed.`]);
          }
        }
        break;
      }
      case "AlterTableStmt":
        await rewriteAlter(s, ctx);
        break;
      case "RenameStmt": {
        ctx.plan.dropMeta.push(s.text);
        if (n.renameType === "OBJECT_COLUMN" && n.relation) {
          ctx.plan.rollbackMeta.push([`ALTER TABLE ${q(relName(n.relation))} RENAME COLUMN ${quoteIdent(n.newname)} TO ${quoteIdent(n.subname)}`]);
        } else if (n.renameType === "OBJECT_TABLE" && n.relation) {
          ctx.plan.rollbackMeta.push([`ALTER TABLE ${quoteIdent(n.newname)} RENAME TO ${quoteIdent(n.relation.relname)}`]);
        }
        break;
      }
      case "UpdateStmt":
      case "DeleteStmt": {
        const table = relName(n.relation);
        const t = findTable(baseline, table);
        ctx.plan.backfill.push(s.text);
        if (t) {
          ctx.plan.analyzeTables.add(t.qualified);
          ctx.plan.irreversible.push(`data changed by ${s.kind === "UpdateStmt" ? "UPDATE" : "DELETE"} on ${t.name}`);
        }
        break;
      }
      case "VacuumStmt":
        // Planner statistics are refreshed at the end of the contract phase.
        break;
      case "CreateEnumStmt": {
        ctx.plan.metaExpand.push(s.text);
        const type = nameList(n.typeName).map(quoteIdent).join(".");
        if (type) ctx.plan.rollbackMeta.push([`DROP TYPE IF EXISTS ${type}`]);
        break;
      }
      case "AlterEnumStmt": {
        ctx.plan.metaExpand.push(s.text);
        const names = nameList(n.typeName);
        const type = names.map(quoteIdent).join(".");
        const lit = (v: string) => `'${String(v).replace(/'/g, "''")}'`;
        if (n.oldVal && n.newVal) {
          ctx.plan.rollbackMeta.push([`ALTER TYPE ${type} RENAME VALUE ${lit(n.newVal)} TO ${lit(n.oldVal)}`]);
        } else if (n.newVal) {
          // PostgreSQL has no ALTER TYPE ... DROP VALUE: the label outlives a rollback, which is harmless while no row uses it.
          ctx.plan.irreversible.push(`enum ${names.join(".")} value ${lit(n.newVal)} (PostgreSQL cannot remove an enum value)`);
          ctx.plan.rollbackMeta.push([`-- Irreversible: ${lit(n.newVal)} stays in enum ${names.join(".")}; PostgreSQL cannot remove enum values, and an unused value changes nothing.`]);
          ctx.plan.notes.push(`${names.join(".")}: ADD VALUE is instant and safe, but it cannot be rolled back. The rollback restores everything else and leaves the unused label in place.`);
        }
        break;
      }
      case "CreateTrigStmt": {
        ctx.plan.metaExpand.push(s.text);
        if (n.trigname && n.relation) ctx.plan.rollbackMeta.push([`DROP TRIGGER IF EXISTS ${quoteIdent(n.trigname)} ON ${q(relName(n.relation))}`]);
        break;
      }
      default:
        ctx.plan.metaExpand.push(s.text);
    }
  }
  return ctx.plan;
}

export interface AssembledPatch {
  expandSql: string;
  contractSql: string;
  rollbackSql: string;
  /** Notes that depend on the chosen index set (foreign-key indexes added or already covered). */
  notes: string[];
}

/** Lays the plan out as expand / contract / rollback scripts with the chosen indexes. */
export function assemblePatch(
  plan: MigrationPlan,
  indexes: { name?: string; sql: string; rollback: string; table: string; columns: string[]; plainKeys?: string[]; comment?: string }[]
): AssembledPatch {
  // A new foreign key gets its own index only when no chosen index already leads with its columns.
  const notes: string[] = [];
  const fkIdx = plan.fkIndexes.filter((f) => {
    const cover = indexes.find((i) => i.table === f.table && i.plainKeys && f.columns.every((c, j) => i.plainKeys![j] === c));
    if (cover) {
      notes.push(`${f.tableName}(${f.columns.join(", ")}): ${cover.name ?? "an index in this patch"} already leads with the new foreign key's column${f.columns.length === 1 ? "" : "s"}, so no second index is added.`);
      return false;
    }
    notes.push(`Indexed ${f.tableName}(${f.columns.join(", ")}) so the new foreign key does not force scans on parent deletes.`);
    return true;
  });
  const touchesSwap = (ix: { table: string; columns: string[] }) => {
    const sw = plan.swapped.get(ix.table);
    return Boolean(sw && ix.columns.some((c) => sw.has(c)));
  };
  const preIdx = indexes.filter((i) => !touchesSwap(i));
  const postIdx = indexes.filter((i) => touchesSwap(i));
  const withComment = (i: { sql: string; comment?: string }) => (i.comment ? `-- ${i.comment}\n${i.sql}` : i.sql);

  const expand: string[] = [];
  if (plan.prechecks.length) {
    expand.push(`-- Precheck: read-only, stops here if the existing data does not fit the new type\n${plan.prechecks[0]}`);
    expand.push(...plan.prechecks.slice(1));
  }
  if (plan.metaExpand.length) {
    expand.push("-- Phase 1 · EXPAND: instant, metadata-only changes; each waits at most 2s for its lock\nSET lock_timeout = '2s'");
    expand.push(...plan.metaExpand);
    expand.push("RESET lock_timeout");
  }
  const cic = [...plan.cicExpand, ...fkIdx.map((f) => f.sql), ...preIdx.map(withComment)];
  if (cic.length) {
    expand.push(`-- Index builds: CONCURRENTLY, outside any transaction block (writes keep flowing)\n${cic[0]}`);
    expand.push(...cic.slice(1));
  }

  const contract: string[] = [];
  if (plan.backfill.length) {
    // Only a DO block commits per batch; a plain UPDATE/DELETE (no single integer key to batch on,
    // or a data statement kept from the migration) is one transaction.
    const allBatched = plan.backfill.every((b) => b.trimStart().startsWith("DO $$"));
    contract.push(
      `-- Phase 2 · BACKFILL: ${allBatched ? "batched, row locks only" : "row locks only; a statement outside a DO block runs as one transaction, so schedule it off-peak"}\n${plan.backfill[0]}`
    );
    contract.push(...plan.backfill.slice(1));
  }
  const meta = [...plan.validate, ...plan.notNull, ...plan.dropMeta];
  if (meta.length) {
    contract.push("-- Phase 3 · VALIDATE & CONTRACT: VALIDATE takes SHARE UPDATE EXCLUSIVE (reads/writes continue)\nSET lock_timeout = '2s'");
    contract.push(...meta);
    contract.push("RESET lock_timeout");
  }
  plan.swaps.forEach((sw, i) => {
    contract.push(`-- Swap ${i + 1}: instant rename in one short transaction\n${sw[0]}`);
    contract.push(...sw.slice(1));
  });
  if (plan.dropIndexes.length) contract.push(...plan.dropIndexes);
  if (postIdx.length) {
    contract.push(`-- Index builds that depend on swapped columns\n${withComment(postIdx[0])}`);
    contract.push(...postIdx.slice(1).map(withComment));
  }
  const analyze = new Set<string>(plan.analyzeTables);
  for (const i of indexes) analyze.add(i.table);
  if (analyze.size) contract.push(`-- Refresh planner statistics\nANALYZE ${[...analyze].join(", ")}`);

  const rollback: string[] = plan.rollbackPrepare.flat();
  const idxRb = [...indexes.map((i) => i.rollback), ...fkIdx.map((f) => f.rollback), ...plan.rollbackIndexes];
  if (idxRb.length) {
    rollback.push(`-- Drop new indexes first (CONCURRENTLY, outside transactions)\n${idxRb[0]}`);
    rollback.push(...idxRb.slice(1));
  }
  const metaRb = [...plan.rollbackMeta].reverse().flat();
  const execMeta = metaRb.filter((s) => !s.startsWith("--"));
  const commentMeta = metaRb.filter((s) => s.startsWith("--"));
  if (execMeta.length) {
    rollback.push("-- Revert schema changes (instant metadata operations)\nSET lock_timeout = '2s'");
    rollback.push(...execMeta);
    rollback.push("RESET lock_timeout");
  }
  if (plan.rollbackIndexesAfter.length) {
    rollback.push(
      `-- Unique indexes built for a constraint: already gone if the constraint was dropped above, removed here if it was never attached\n${plan.rollbackIndexesAfter[0]}`
    );
    rollback.push(...plan.rollbackIndexesAfter.slice(1));
  }
  [...plan.rollbackSwaps].reverse().forEach((sw) => {
    rollback.push(`-- Swap back to the original column (values from before the swap were never modified)\n${sw[0]}`);
    rollback.push(...sw.slice(1));
  });
  for (const c of commentMeta) rollback.push(c);

  const join = (blocks: string[]) =>
    blocks
      .map((b) => b.trim())
      .filter(Boolean)
      .map((b) => {
        const lines = b.split("\n");
        const commentOnly = lines.every((l) => l.trim() === "" || l.trim().startsWith("--"));
        return commentOnly || b.endsWith(";") ? b : `${b};`;
      })
      .join("\n\n");

  return {
    expandSql: join(expand) || "-- No expand-phase changes required.",
    contractSql: join(contract) || "-- No contract-phase changes required.",
    rollbackSql: join(rollback) || "-- Nothing to roll back.",
    notes,
  };
}
