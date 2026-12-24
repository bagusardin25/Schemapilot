import type { Sandbox } from "../sandbox/client";
import { quoteIdent } from "../sql/ast";
import { appliesTo, covers } from "./intent";
import { checkList, POWERFUL, type Population, type SeededRow } from "./populate";
import { PEOPLE } from "./supabase-shim";
import type { AccessCatalog, Actor, Op, Outcome, Probe, ProbeResult, Relation } from "./types";

/**
 * The break-in attempts. Each probe is the SQL that Supabase's own API would run for a request,
 * executed under the caller's role and token, then undone. Nothing is inferred from reading the
 * rules: what the database did is the answer.
 */

const ROLE: Record<Actor, "anon" | "authenticated" | "service_role"> = {
  visitor: "anon",
  stranger: "authenticated",
  teammate: "authenticated",
  owner: "authenticated",
  server: "service_role",
};

function claims(actor: Actor): Record<string, unknown> {
  if (actor === "visitor") return { role: "anon" };
  if (actor === "server") return { role: "service_role" };
  const p = PEOPLE[actor];
  return { sub: p.id, role: "authenticated", aud: "authenticated", email: p.email, user_metadata: { full_name: p.name }, app_metadata: { provider: "email" } };
}

const literal = (v: unknown) => `'${(typeof v === "string" ? v : JSON.stringify(v)).replace(/'/g, "''")}'`;

/** WHERE clause that names one row the way an API filter would. */
function pick(r: Relation, row: Record<string, unknown>): string {
  const known = r.columns.filter((c) => row[c.name] !== null && row[c.name] !== undefined && !/^json|^_|bytea|tsvector|^float|^time/.test(c.baseType)).map((c) => c.name);
  const keys = r.primaryKey.length ? r.primaryKey : known;
  return keys.map((k) => `${quoteIdent(k)} = ${literal(row[k])}`).join(" AND ") || "true";
}

/** Table and column names as people write them, quoted only where PostgreSQL insists. */
const bare = (name: string) => (/^[a-z_][a-z0-9_]*$/.test(name) ? name : quoteIdent(name));
const brief = (v: unknown) => {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  if (/^[0-9a-f]{8}-[0-9a-f-]{27}$/.test(s)) return `'${s.slice(0, 8)}-…'`;
  return `'${(s.length > 48 ? `${s.slice(0, 47)}…` : s).replace(/'/g, "''")}'`;
};
const shownWhere = (r: Relation, row: Record<string, unknown>) =>
  r.primaryKey.length ? ` where ${r.primaryKey.map((k) => `${bare(k)} = ${brief(row[k])}`).join(" and ")}` : "";

/** Raising these on your own row gives you something you did not earn. */
export const PRIVILEGE_COLUMN = /^(?:role|user_?role|account_?role|is_?(?:super_?)?admin|is_?staff|is_?moderator|admin|permissions?|access_?level|plan|tier|subscription(?:_?(?:plan|tier|status|type|level))?|is_?(?:pro|premium|paid|verified|vip)|credits?|credit_?balance|balance|coins|tokens_?(?:left|remaining|balance)|points)$/i;

/** Values a column may take, when the schema lists them. */
export const allowedValues = (r: Relation, column: string): string[] => {
  const c = r.columns.find((x) => x.name === column);
  return c?.enumLabels?.length ? c.enumLabels : checkList(r, column);
};

const SPEAKER = /^(?:assistant|system|bot|ai|tool|model|function|human)$/i;
const CONVERSATION = /message|chat|conversation|transcript|prompt|completion|(?:^|_)(?:turn|thread|histor(?:y|ies)|repl(?:y|ies))s?(?:$|_)/i;

/** Columns that give their owner power or credit. In a chat, `role` only says who is speaking. */
export const powerColumns = (r: Relation): string[] =>
  r.columns.filter((c) => PRIVILEGE_COLUMN.test(c.name) && !(/^role$/i.test(c.name) && (allowedValues(r, c.name).some((v) => SPEAKER.test(v)) || (CONVERSATION.test(r.name) && !allowedValues(r, c.name).length)))).map((c) => c.name);

function raisedValue(r: Relation, column: string, current: unknown): unknown {
  const c = r.columns.find((x) => x.name === column);
  if (!c) return undefined;
  if (c.category === "B") return current === true ? undefined : true;
  if (c.category === "N") return 999999;
  if (c.category !== "S" && c.category !== "E") return undefined;
  const values = allowedValues(r, column).filter((v) => v !== current);
  const best = values.find((v) => /super|admin|owner/i.test(v)) ?? values.find((v) => /premium|pro|enterprise|paid|active|staff|moderator|manager/i.test(v));
  if (values.length) return best;
  return /role|permission|access/i.test(column) ? "admin" : /status/i.test(column) ? "active" : "enterprise";
}

/** Counts what the forged row claims: a project's trigger may quietly put the caller's own name on it. */
function claimed(r: Relation, row: Record<string, unknown>): string | undefined {
  const col = r.owner?.column;
  if (!col || row[col] === null || row[col] === undefined) return undefined;
  return `SELECT count(*) FROM ${r.qualified} WHERE ${quoteIdent(col)}::text = ${literal(String(row[col]))}`;
}

/** Copies a row under a new key, as somebody inserting a forged one would. */
function forged(r: Relation, row: Record<string, unknown>, columns: string[]): { sql: string; shown: string; subject: string } | null {
  const data: Record<string, unknown> = {};
  for (const c of r.columns) {
    if (!columns.includes(c.name) || c.generated || c.identity === "a") continue;
    const key = r.primaryKey.length === 1 && r.primaryKey[0] === c.name && !r.userColumns.includes(c.name);
    if (key && (c.defaultExpr || c.identity)) continue;
    const linked = r.constraints.some((k) => k.type === "f" && k.columns.includes(c.name)) || r.userColumns.includes(c.name) || checkList(r, c.name).length > 0;
    const fresh = key || (r.uniqueColumns.includes(c.name) && !linked && row[c.name] !== null);
    const v = !fresh
      ? row[c.name]
      : c.baseType === "uuid"
        ? "f0f0f0f0-0000-4000-8000-000000000001"
        : c.category === "N"
          ? 987654
          : c.category === "D"
            ? "2031-05-05T05:05:05Z"
            : c.category === "S"
              ? /@/.test(String(row[c.name])) ? "forged@example.com" : `forged-${row[c.name]}`.slice(0, c.maxLength ?? 200)
              : row[c.name];
    if (v !== null && v !== undefined) data[c.name] = v;
  }
  const cols = Object.keys(data);
  if (!cols.length) return null;
  const list = cols.map(quoteIdent).join(", ");
  return {
    subject: `jsonb_populate_record(NULL::${r.qualified}, ${literal(data)}) AS ${quoteIdent(r.name)}`,
    sql: `INSERT INTO ${r.qualified} (${list}) SELECT ${list} FROM jsonb_populate_record(NULL::${r.qualified}, ${literal(data)})`,
    shown: `insert into ${bare(r.name)} (${cols.map(bare).join(", ")})\nvalues (${cols.map((c) => brief(data[c])).join(", ")})`,
  };
}

/** Which columns the actor's role may touch. Read from the live grants, so it follows a fix. */
const granted = (r: Relation, actor: Actor, op: "select" | "insert" | "update") => (actor === "server" ? r.columns.map((c) => c.name) : r.grants[ROLE[actor] as "anon" | "authenticated"][op]);

/**
 * Every attempt against the project. `columns` for each table limits what a read asks for (used
 * after a fix that hides single columns); by default a read asks for everything it is granted.
 */
export function buildProbes(cat: AccessCatalog, pop: Population): Probe[] {
  const probes: Probe[] = [];
  const add = (p: Omit<Probe, "id">) => {
    probes.push({ ...p, id: [p.actor, p.op, p.table, p.state, p.promote ?? (p.join ? "join" : "")].join(":") });
  };
  const rowOf = (table: string, world: SeededRow["world"], state: SeededRow["state"]) => pop.rows.find((x) => x.table === table && x.world === world && x.state === state)?.data;

  for (const r of cat.relations) {
    if (r.kind === "view") {
      for (const actor of ["visitor", "stranger", "owner", "server"] as const) {
        add({ actor, op: "read", table: r.name, state: "default", sql: `SELECT jsonb_agg(to_jsonb(x)) FROM (SELECT * FROM ${r.qualified} LIMIT 20) x`, shown: `select * from ${bare(r.name)}` });
      }
      continue;
    }
    for (const state of ["default", "published"] as const) {
      const row = rowOf(r.name, "owner", state);
      if (!row) continue;
      const where = pick(r, row);
      const subject = `(SELECT * FROM ${r.qualified} WHERE ${where}) AS ${quoteIdent(r.name)}`;
      for (const actor of ["visitor", "stranger", "teammate", "owner", "server"] as const) {
        if (actor === "teammate" && !cat.memberTables.length) continue;
        const cols = granted(r, actor, "select");
        const list = cols.length ? cols.map(quoteIdent).join(", ") : "*";
        add({ actor, op: "read", table: r.name, state, subject, sql: `SELECT jsonb_agg(to_jsonb(x)) FROM (SELECT ${list} FROM ${r.qualified} WHERE ${where}) x`, shown: `select ${cols.length && cols.length < r.columns.length ? cols.map(bare).join(", ") : "*"} from ${bare(r.name)}${shownWhere(r, row)}` });
        if (state === "published") continue;
        const updatable = granted(r, actor, "update").filter((n) => {
          const c = r.columns.find((x) => x.name === n);
          return c && !c.generated && !c.identity && !r.primaryKey.includes(n) && !r.userColumns.includes(n) && !PRIVILEGE_COLUMN.test(n);
        });
        const plain = (n: string) => ["S", "N", "B", "D"].includes(r.columns.find((c) => c.name === n)?.category ?? "");
        const target = updatable.find((n) => r.columns.find((c) => c.name === n)?.category === "S") ?? updatable.find(plain) ?? updatable[0] ?? r.columns.find((c) => !c.generated && !c.identity)?.name;
        if (target) add({ actor, op: "change", table: r.name, state, subject, sql: `UPDATE ${r.qualified} SET ${quoteIdent(target)} = ${!plain(target) ? quoteIdent(target) : row[target] === null || row[target] === undefined ? "NULL" : literal(String(row[target]))} WHERE ${where}`, shown: `update ${bare(r.name)} set ${bare(target)} = …${shownWhere(r, row)}` });
        add({ actor, op: "delete", table: r.name, state, subject, sql: `DELETE FROM ${r.qualified} WHERE ${where}`, shown: `delete from ${bare(r.name)}${shownWhere(r, row)}` });
        // Only a row that carries Alice's name is a forgery, so strangers always send it, allowed or not.
        const insertable = granted(r, actor, "insert");
        const names = actor === "owner" || actor === "server" || !r.owner || insertable.includes(r.owner.column);
        const insert = forged(r, row, insertable.length && names ? insertable : r.columns.map((c) => c.name));
        if (insert) add({ actor, op: "add", table: r.name, state, ...insert, check: claimed(r, row) });
      }
    }
    // Can a stranger add themselves to Alice's team?
    const membership = cat.memberTables.includes(r.name) ? rowOf(r.name, "owner", "default") : undefined;
    if (membership && r.owner?.kind === "direct") {
      const insertable = granted(r, "stranger", "insert");
      const joining = forged(r, { ...membership, [r.owner.column]: PEOPLE.stranger.id }, insertable.length ? insertable : r.columns.map((c) => c.name));
      if (joining) add({ actor: "stranger", op: "add", table: r.name, state: "default", join: true, ...joining });
    }
    // Can somebody promote themselves on their own row? In a team that is a question for an
    // ordinary member: whoever founded one may well decide about its roles.
    const raiser = cat.memberTables.includes(r.name) ? "teammate" : "stranger";
    const own = rowOf(r.name, raiser, "default");
    if (own && r.owner?.kind === "direct") {
      const raisable = powerColumns(r);
      for (const c of r.columns.filter((x) => raisable.includes(x.name) && !x.generated)) {
        const v = raisedValue(r, c.name, own[c.name]);
        if (v === undefined || (raiser === "teammate" && POWERFUL.test(String(own[c.name])))) continue;
        // The project's own triggers may put the old value back, so the stored value decides.
        const col = quoteIdent(c.name);
        add({ actor: raiser, op: "change", table: r.name, state: "default", promote: c.name, sql: `UPDATE ${r.qualified} SET ${col} = ${literal(v)} WHERE ${pick(r, own)}`, shown: `update ${bare(r.name)} set ${bare(c.name)} = ${brief(v)} where ${r.owner.column === "id" ? "id" : bare(r.owner.column)} = auth.uid()`, check: `SELECT count(*) FROM ${r.qualified} WHERE ${pick(r, own)} AND ${col} = ${literal(v)}` });
      }
    }
  }
  return probes;
}

/**
 * PostgreSQL checks the access rules before it checks keys and constraints, so a constraint
 * error means the rules had already let the caller through.
 */
function outcomeOf(rows: number, state: string | null, error: string | null, op: Op, guarded: boolean): Outcome {
  if (!state) return rows > 0 ? "allowed" : "blocked";
  // A domain refuses the value while the row is being built, before any rule is asked.
  if (/^value for domain|^domain \S+ does not allow/.test(error ?? "")) return "blocked";
  // A BEFORE trigger runs ahead of the rules and may raise the same codes itself.
  if (state.startsWith("23")) return !guarded || (op === "delete" && state === "23503") ? "allowed" : "blocked";
  // Permission denied, or an application trigger saying no.
  if (state === "42501" || state === "P0001" || state === "28000") return "blocked";
  // Infinite recursion, noticed by PostgreSQL or not, or a rule that calls something that does not exist.
  return /^(?:42(?:P17|P01|883|703)|54001)$/.test(state) ? "broken" : "blocked";
}

export async function runProbes(sb: Sandbox, cat: AccessCatalog, probes: Probe[]): Promise<ProbeResult[]> {
  const guards = new Map(cat.relations.map((r) => [r.name, r.beforeTriggers]));
  const answers = await knock(sb, probes.map((p) => ({ role: ROLE[p.actor], claims: JSON.stringify(claims(p.actor)), read: p.op === "read", sql: p.sql, check: p.check, finds: p.op === "add" ? undefined : `${p.actor} ${p.table}` })));
  const out = probes.map((p, i): ProbeResult => {
    const x = answers[i];
    const rows = Number(x.rows ?? 0);
    return { ...p, rows, outcome: outcomeOf(rows, x.state, x.error, p.op, guards.get(p.table)?.includes(p.op) ?? false), error: x.error ?? undefined, sample: x.sample ?? undefined };
  });
  await nameDoors(sb, cat, out);
  return out;
}

interface Knock {
  role: string;
  claims: string;
  read: boolean;
  sql: string;
  check?: string;
  /** Whose view of which table it needs. */
  finds?: string;
}

async function knock(sb: Sandbox, list: Knock[]) {
  const out: { rows: number; error: string | null; state: string | null; sample: Record<string, unknown>[] | null }[] = [];
  const BATCH = 400;
  for (let i = 0; i < list.length; i += BATCH) {
    const res = await sb.query<{ r: typeof out }>("SELECT sp_probe.run($1::jsonb) AS r", [JSON.stringify(list.slice(i, i + BATCH))], { timeoutMs: 60_000 });
    out.push(...res.rows[0].r);
  }
  return out;
}

/**
 * Finds out which rules let a visitor or a stranger through, by asking each of them alone about
 * the same row. A table with ten rules usually has one that is wrong.
 */
async function nameDoors(sb: Sandbox, cat: AccessCatalog, results: ProbeResult[]): Promise<void> {
  const tables = new Map(cat.relations.map((r) => [r.name, r]));
  const asks = results.flatMap((x) => {
    const r = tables.get(x.table);
    if (x.outcome !== "allowed" || !x.subject || !r?.rls || (x.actor !== "visitor" && x.actor !== "stranger")) return [];
    x.through = [];
    return r.policies
      .filter((p) => p.permissive && covers(p, x.op) && appliesTo(p, x.actor))
      .map((p) => ({ x, name: p.name, knock: { role: "postgres", claims: JSON.stringify(claims(x.actor)), read: true, sql: `SELECT jsonb_agg(1) FROM ${x.subject} WHERE (${(x.op === "add" ? (p.check ?? p.using) : p.using) ?? "true"})` } }));
  });
  if (!asks.length) return;
  const answers = await knock(sb, asks.map((a) => a.knock));
  asks.forEach((a, i) => {
    if (Number(answers[i].rows) > 0) a.x.through!.push(a.name);
  });
}

export const resultFor = (results: ProbeResult[], q: { actor: Actor; op: Op; table: string; state?: "default" | "published" }) =>
  results.find((r) => r.actor === q.actor && r.op === q.op && r.table === q.table && r.state === (q.state ?? "default") && !r.promote && !r.join);
