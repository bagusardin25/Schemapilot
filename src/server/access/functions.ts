import { SandboxTimeoutError, type Sandbox } from "../sandbox/client";
import { quoteIdent } from "../sql/quote";
import { expected, privateColumns, sensitivity } from "./intent";
import { POWERFUL, type Population } from "./populate";
import { allowedValues, claims, knock, powerColumns, ROLE } from "./probes";
import { PEOPLE } from "./supabase-shim";
import type { AccessCatalog, Actor, Finding, FunctionInfo, FunctionParam, Judging, Relation, Severity, TableIntent } from "./types";

/**
 * Functions the API offers to everybody (`supabase.rpc(…)`). One that runs with its creator's
 * rights skips every access rule, so the rules on the tables say nothing about it. Each of them
 * is really called, as a visitor and as Sam, with what a stranger can know about Alice. What
 * counts is whether Alice's data came back or changed, not what the function looks like.
 *
 * Functions that run with the caller's own rights add nothing to what the tables already show.
 */

/** How somebody would come by the value that points the function at Alice. */
type Known = "nothing" | "person" | "number" | "row";

/** One row that is different after the call. */
export interface Effect {
  table: string;
  what: "changed" | "deleted" | "added";
  /** Whose row it is, when the row says so. */
  whose: "owner" | "stranger" | null;
  columns: string[];
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}

export interface Call {
  id: string;
  /** Label of the function, as in `FunctionInfo.label`. */
  fn: string;
  actor: Actor;
  /** Whose ids are passed in: Alice's, or the caller's own. */
  about: "owner" | "stranger";
  known: Known;
  sql: string;
  shown: string;
  watch: string | null;
  /** Everything passed in: getting it back proves nothing. */
  given: string[];
}

export interface CallResult extends Call {
  /** ran: it finished. refused: it said no. failed: it could not run here, which proves nothing. */
  outcome: "ran" | "refused" | "failed";
  error?: string;
  values: unknown[];
  effects: Effect[];
}

const literal = (v: string) => `'${v.replace(/'/g, "''")}'`;
const bare = (name: string) => (/^[a-z_][a-z0-9_]*$/.test(name) ? name : quoteIdent(name));
const escape = (s: string) => s.replace(/[$]/g, "\\$&");
const uncomment = (sql: string) => sql.replace(/--[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");

/** The accounts themselves, which a function may delete or change although no API table shows them. */
export const ACCOUNTS = "auth.users";

/** Tables a function works on, in the order it names them, with the aliases it gives them. */
function mentions(fn: FunctionInfo, cat: AccessCatalog): { tables: Relation[]; alias: Map<string, Relation> } {
  const src = uncomment(`${fn.body}\n${fn.consults}`);
  const byName = new Map(cat.relations.map((r) => [r.name, r]));
  const tables: Relation[] = [];
  const alias = new Map<string, Relation>();
  for (const m of src.matchAll(/\b(?:from|join|update|into)\s+(?:only\s+)?(?:"?public"?\s*\.\s*)?"?([A-Za-z_][\w$]*)"?(?!\s*\()(?:\s+(?:as\s+)?"?([A-Za-z_][\w$]*)"?)?/gi)) {
    const r = byName.get(m[1]);
    if (!r) continue;
    if (!tables.includes(r)) tables.push(r);
    if (!alias.has(m[1].toLowerCase())) alias.set(m[1].toLowerCase(), r);
    if (m[2] && !/^(?:where|set|on|values|select|join|left|right|inner|full|cross|order|group|limit|returning|using|for|union|having|loop|as|default|natural|and|or|do|then|with|except|intersect|offset|fetch|when)$/i.test(m[2])) alias.set(m[2].toLowerCase(), r);
  }
  return { tables, alias };
}

const paramRef = (fn: FunctionInfo, p: FunctionParam) => {
  const n = fn.params.indexOf(p) + 1;
  return `(?:(?:"?${escape(fn.name)}"?\\s*\\.\\s*)?"?${escape(p.name)}"?(?![\\w(.])|\\$${n}(?!\\d))`;
};

/** The column a parameter is compared with: WHERE o.id = p_order_id. */
function columnFor(fn: FunctionInfo, p: FunctionParam, seen: ReturnType<typeof mentions>): { table: Relation; column: string } | null {
  const src = uncomment(fn.body);
  const ref = paramRef(fn, p);
  const col = String.raw`(?:"?([A-Za-z_][\w$]*)"?\s*\.\s*)?"?([A-Za-z_][\w$]*)"?(?:::\w+)?`;
  const found: { table: Relation; column: string }[] = [];
  for (const re of [new RegExp(`${col}\\s*=\\s*(?:any\\s*\\(\\s*)?${ref}`, "gi"), new RegExp(`(?<![\\w.])${ref}(?:::\\w+)?\\s*=\\s*${col}`, "gi")]) {
    for (const m of src.matchAll(re)) {
      const [, owner, column] = m;
      if (!column || (column.toLowerCase() === p.name.toLowerCase() && owner?.toLowerCase() === fn.name.toLowerCase())) continue;
      const named = owner ? seen.alias.get(owner.toLowerCase()) : undefined;
      const table = named ?? (owner ? undefined : seen.tables.find((t) => t.columns.some((c) => c.name.toLowerCase() === column.toLowerCase())));
      const real = table?.columns.find((c) => c.name.toLowerCase() === column.toLowerCase());
      if (table && real) found.push({ table, column: real.name });
    }
  }
  return found.find((f) => pointsAtRow(f.table, f.column)) ?? null;
}

/** Columns that find a row, as opposed to the ones that describe it. */
const pointsAtRow = (r: Relation, column: string) =>
  r.primaryKey.includes(column) || r.userColumns.includes(column) || r.uniqueColumns.includes(column) || r.constraints.some((k) => k.type === "f" && k.columns.includes(column)) || /(?:^|_)(?:id|uuid|e_?mail|slug|username|handle|phone)$/i.test(column);

const SECRET = /token|secret|(?:^|_)otp|(?:^|_)pin(?:$|_)|passw|passcode|signature|api_?key|hash$|(?:^|_)code$/i;
const PERSON = /^(?:(?:auth_|target_|for_|of_|the_|from_|to_|current_|new_|other_)?(?:users?|owner|profile|member|customer|client|student|patient|author|creator|sender|receiver|recipient|seller|buyer|person|account|caller|admin|employee|driver|referrer|referred|follower|following)(?:_?(?:id|uuid|uid))?|uid|user_?uuid)$/i;
const SQL_TEXT = /^(?:sql|query|statement|command|sql_?(?:query|text|string|statement|command)|query_?(?:text|string|sql)|q|stmt)$/i;
/** A well-formed token that nobody was given. */
const WRONG = "00000000-0000-4000-8000-000000000000";
const plainName = (name: string) => name.replace(/_ids$/i, "_id").replace(/^(?:p|in|v|arg|param|input|i|_)?_+/i, "").replace(/_(?:param|input|in|arg)$/i, "") || name;

/** Does the function run a text it is given as SQL? */
export function runsSql(fn: FunctionInfo): FunctionParam | undefined {
  const src = uncomment(fn.body);
  return fn.params.find((p) => p.category === "S" && SQL_TEXT.test(plainName(p.name)) && new RegExp(`\\bexecute\\b[^;]*${paramRef(fn, p)}`, "i").test(src));
}

interface Argument {
  sql: string;
  shown: string;
  value: string | null;
  known: Known;
}

/**
 * What somebody would pass. Ids point at one person's rows, everything else is chosen the way a
 * cheat would: the highest role, a large amount, a search for everything. Tokens and codes are
 * never right, because a stranger does not have them.
 */
function argumentFor(fn: FunctionInfo, p: FunctionParam, about: "owner" | "stranger", cat: AccessCatalog, pop: Population, seen: ReturnType<typeof mentions>, steal: string | null): Argument {
  const cast = (value: string, known: Known = "nothing"): Argument => ({ sql: `${literal(value)}::${p.type}`, shown: /^-?\d+(?:\.\d+)?$/.test(value) && p.category === "N" ? value : value === "true" ? value : literal(UUID.test(value) ? `${value.slice(0, 8)}-…` : value), value, known });
  const name = plainName(p.name);
  const me = PEOPLE[about];
  const rowOf = (table: string) => pop.rows.find((r) => r.table === table && r.world === about && r.state === "default")?.data;
  const pointed = (v: unknown): Argument | null => {
    if (v === null || v === undefined || typeof v === "object") return null;
    const value = String(v);
    // An id of the wrong type says that this is not the column that was meant.
    if (p.base === "uuid" ? !UUID.test(value) : p.category === "N" && !/^-?\d+(?:\.\d+)?$/.test(value)) return null;
    return cast(value, value === me.id || value === me.email ? "person" : p.category === "N" ? "number" : "row");
  };
  if (steal && runsSql(fn) === p) return cast(steal);
  if (p.category === "A") {
    if (/^_(?:uuid|text|varchar|int[48])$/.test(p.base)) {
      const one = argumentFor(fn, { ...p, type: p.type.replace(/\[\]$/, ""), base: p.base.slice(1), category: /int/.test(p.base) ? "N" : p.base === "_uuid" ? "U" : "S" }, about, cat, pop, seen, null);
      if (one.known !== "nothing") return { sql: `ARRAY[${one.sql}]::${p.type}`, shown: `array[${one.shown}]`, value: one.value, known: one.known };
    }
    return cast("{}");
  }
  const text = p.category === "S" || p.base === "uuid";
  if (text && SECRET.test(name) && !/^(?:country|currency|language|lang|zip|postal|area|color|colour)_?code$/i.test(name)) return cast(WRONG);

  const matched = columnFor(fn, p, seen);
  if (matched) {
    const arg = pointed(rowOf(matched.table.name)?.[matched.column]);
    if (arg) return arg;
  }
  if (text && PERSON.test(name)) return cast(me.id, "person");
  if (p.category === "S" && /e_?mail/i.test(name)) return cast(me.email, "person");
  if (text || p.category === "N") {
    const thing = /^(.+?)_?(?:id|uuid)$/i.exec(name)?.[1]?.toLowerCase();
    if (thing) {
      const same = (t: Relation) => [thing, `${thing}s`, `${thing}es`, thing.replace(/y$/, "ies")].includes(t.name.toLowerCase()) || t.name.toLowerCase().endsWith(`_${thing}s`);
      for (const t of [...seen.tables, ...cat.relations.filter((r) => r.kind === "table")]) {
        const row = rowOf(t.name);
        if (!row) continue;
        const v = same(t) && t.primaryKey.length === 1 ? row[t.primaryKey[0]] : t.columns.some((c) => c.name.toLowerCase() === `${thing}_id`) ? row[t.columns.find((c) => c.name.toLowerCase() === `${thing}_id`)!.name] : undefined;
        const arg = pointed(v);
        if (arg) return arg;
      }
    }
    if (/^id$/i.test(name) || p.base === "uuid") {
      for (const t of seen.tables) {
        const arg = t.primaryKey.length === 1 ? pointed(rowOf(t.name)?.[t.primaryKey[0]]) : null;
        if (arg && (p.base !== "uuid" || /^[0-9a-f-]{36}$/.test(arg.value!))) return arg;
      }
      // It points at something unknown: leave it out when that is allowed.
      if (p.base === "uuid") return cast(me.id, p.hasDefault ? "nothing" : "row");
    }
  }

  switch (p.category) {
    case "N":
      if (/limit|size|top|max|count|per_page/i.test(name)) return cast("20");
      if (/offset|skip|min(?:imum)?(?:$|_)/i.test(name)) return cast("0");
      if (/page|version|level/i.test(name)) return cast("1");
      if (/days?|hours?|months?|years?|minutes?|weeks?/i.test(name)) return cast("30");
      if (/^(?:lat|lng|lon|latitude|longitude)/i.test(name)) return cast("1");
      if (/rating|score|stars/i.test(name)) return cast("4");
      return cast(/^int2$/.test(p.base) ? "100" : "1000");
    case "B":
      return cast("true");
    case "D":
      return cast(/^time/.test(p.base) && !/stamp/.test(p.base) ? "09:30:00" : /end|to$|until|before|max|expir/i.test(name) ? "2100-01-01" : /start|from|since|after|min/i.test(name) ? "2000-01-01" : "2026-06-01");
    case "T":
      return cast("1 day");
    case "E":
    case "S": {
      const column = seen.tables.flatMap((t) => t.columns.filter((c) => c.name.toLowerCase() === name.toLowerCase()).map((c) => ({ t, c })))[0];
      const values = p.enumLabels?.length ? p.enumLabels : column ? allowedValues(column.t, column.c.name) : [];
      const now = column ? rowOf(column.t.name)?.[column.c.name] : undefined;
      const others = values.filter((v) => v !== now);
      const best = others.find((v) => /super|admin|owner/i.test(v)) ?? others.find((v) => /premium|pro|enterprise|paid|active|approved|completed|staff|manager/i.test(v)) ?? others[0] ?? values[0];
      if (best) return cast(best);
      if (/role/i.test(name)) return cast("admin");
      if (/plan|tier|subscription/i.test(name)) return cast("enterprise");
      if (/status|state/i.test(name)) return cast("active");
      if (/search|query|term|keyword|filter|^q$|pattern/i.test(name)) return cast("");
      if (/url|link|avatar|image/i.test(name)) return cast("https://example.com/changed");
      return cast("changed by a stranger");
    }
    default:
      if (/^json/.test(p.base)) return cast(new RegExp(`array_(?:elements|length)\\w*\\s*\\(\\s*${paramRef(fn, p)}`, "i").test(uncomment(fn.body)) ? "[]" : "{}");
      return { sql: `NULL::${p.type}`, shown: "null", value: null, known: "nothing" };
  }
}

/** Reads the rows of Alice, Sam and the team in these tables, with the place each is stored at. */
function watchSql(tables: Relation[], pop: Population, accounts: boolean): string | null {
  const people = [PEOPLE.owner.id, PEOPLE.stranger.id, PEOPLE.teammate.id, PEOPLE.admin.id];
  const parts = tables.slice(0, 40).map((t) => {
    const mine = pop.rows.filter((r) => r.table === t.name);
    const keyed = t.primaryKey.length ? mine.map((r) => `(${t.primaryKey.map((k) => `x.${quoteIdent(k)}::text = ${literal(String(r.data[k]))}`).join(" AND ")})`) : [];
    const owned = t.owner?.kind === "direct" ? [`x.${quoteIdent(t.owner.column)}::text IN (${people.map(literal).join(", ")})`] : [];
    const where = [...keyed, ...owned].join(" OR ") || "true";
    return `${literal(t.name)}, (SELECT coalesce(jsonb_agg(jsonb_build_array(x.at_, x.row_)), '[]') FROM (SELECT x.ctid::text AS at_, to_jsonb(x) AS row_ FROM ${t.qualified} x WHERE ${where} LIMIT 200) x)`;
  });
  if (accounts) parts.push(`${literal(ACCOUNTS)}, (SELECT coalesce(jsonb_agg(jsonb_build_array(x.ctid::text, jsonb_build_object('id', x.id, 'email', x.email, 'role', x.role, 'raw_app_meta_data', x.raw_app_meta_data, 'raw_user_meta_data', x.raw_user_meta_data))), '[]') FROM auth.users x WHERE x.id::text IN (${people.map(literal).join(", ")}))`);
  return parts.length ? `SELECT jsonb_build_object(${parts.join(", ")})` : null;
}

/** Loops without a fixed end cannot be stopped in the sandbox, so such a function is not called. */
export const mayHang = (fn: FunctionInfo) => {
  const src = uncomment(`${fn.body}\n${fn.consults}`);
  return /pg_sleep|\bwhile\b/i.test(src) || /(?:^|[;\s])(?<!\bfor\b[^;]*)loop\b/i.test(src.replace(/\bfor(?:each)?\b[^;]*?\bloop\b/gi, " ").replace(/\bend\s+loop\b/gi, " "));
};

/** The API can only pass arguments by name. */
export const callable = (fn: FunctionInfo) => fn.definer && fn.params.every((p) => p.name) && (fn.callers.anon || fn.callers.authenticated);

/**
 * Every call to make. `earlier` are the calls made before a fix: the same requests are sent again,
 * also where nobody may call the function any more.
 */
export function buildCalls(cat: AccessCatalog, pop: Population, earlier?: Call[]): Call[] {
  if (earlier) return earlier.map(({ id, fn, actor, about, known, sql, shown, watch, given }) => ({ id, fn, actor, about, known, sql, shown, watch, given }));
  const calls: Call[] = [];
  for (const fn of cat.functions) {
    if (!callable(fn) || mayHang(fn)) continue;
    const seen = mentions(fn, cat);
    const dynamic = /\bexecute\b/i.test(fn.body);
    const tables = dynamic ? cat.relations : seen.tables;
    const watch = fn.volatile ? watchSql(tables.filter((r) => r.kind === "table"), pop, /auth\s*\.\s*"?users/i.test(`${fn.body} ${fn.consults}`)) : null;
    const target = runsSql(fn) ? pop.rows.find((r) => r.world === "owner" && r.state === "default" && cat.relations.some((t) => t.name === r.table && t.owner && t.primaryKey.length)) : undefined;
    const victim = target && cat.relations.find((t) => t.name === target.table)!;
    const steals = victim ? [`UPDATE ${victim.qualified} SET ${quoteIdent(victim.primaryKey[0])} = ${quoteIdent(victim.primaryKey[0])}`, `SELECT * FROM ${victim.qualified}`] : [null];
    steals.forEach((steal, n) => {
      const add = (actor: Actor, about: Call["about"]) => {
        const given = fn.params.map((p) => ({ p, a: argumentFor(fn, p, about, cat, pop, seen, steal) }));
        // A default is what the app sends when it leaves something out; only what points at somebody is always given.
        const used = given.filter(({ p, a }) => !p.hasDefault || a.known !== "nothing");
        const rank: Known[] = ["row", "number", "person", "nothing"];
        const list = used.map(({ p, a }) => `${quoteIdent(p.name)} => ${a.sql}`).join(", ");
        const call = `public.${quoteIdent(fn.name)}(${list})`;
        calls.push({
          id: [actor, about === "owner" ? "alice" : "self", fn.label, ...(n ? [n] : [])].join(":"),
          fn: fn.label,
          actor,
          about,
          known: rank.find((k) => used.some((u) => u.a.known === k)) ?? "nothing",
          sql: fn.returns === "void" ? `SELECT jsonb_agg('null'::jsonb) FROM (SELECT ${call}) x` : `SELECT jsonb_agg(x.v) FROM (SELECT to_jsonb(${call}) AS v LIMIT 60) x`,
          shown: `select * from ${bare(fn.name)}(${used.map(({ p, a }) => `${bare(p.name)} => ${a.shown}`).join(", ")})`,
          watch,
          given: used.map((u) => u.a.value).filter((v): v is string => v !== null),
        });
      };
      if (fn.callers.anon) add("visitor", "owner");
      if (fn.callers.authenticated) {
        add("stranger", "owner");
        if (fn.volatile && !steal) add("stranger", "stranger");
        if (!steal) add("owner", "owner");
      }
      if (fn.callers.service_role && !steal) add("server", "owner");
    });
  }
  return calls;
}

type Snapshot = Record<string, [string, Record<string, unknown>][]>;

function effectsOf(cat: AccessCatalog, was: Snapshot, now: Snapshot): Effect[] {
  const out: Effect[] = [];
  for (const [table, rows] of Object.entries(was)) {
    const r = cat.relations.find((x) => x.name === table);
    const key = r?.primaryKey.length ? r.primaryKey : table === ACCOUNTS ? ["id"] : null;
    const id = ([ctid, row]: [string, Record<string, unknown>]) => (key ? JSON.stringify(key.map((k) => row[k])) : ctid);
    // Search indexes and generated columns follow the others.
    const derived = new Set(r?.columns.filter((c) => c.generated || c.baseType === "tsvector").map((c) => c.name));
    const owner = table === ACCOUNTS ? "id" : r?.owner?.kind === "direct" ? r.owner.column : null;
    const later = new Map((now[table] ?? []).map((x) => [id(x), x]));
    const whose = (row: Record<string, unknown>): Effect["whose"] => (owner && row[owner] === PEOPLE.owner.id ? "owner" : owner && row[owner] === PEOPLE.stranger.id ? "stranger" : null);
    for (const x of rows) {
      const y = later.get(id(x));
      later.delete(id(x));
      if (!y) out.push({ table, what: "deleted", whose: whose(x[1]), columns: [], before: x[1], after: null });
      else if (y[0] !== x[0]) out.push({ table, what: "changed", whose: whose(x[1]), columns: Object.keys(y[1]).filter((c) => !derived.has(c) && JSON.stringify(x[1][c]) !== JSON.stringify(y[1][c])), before: x[1], after: y[1] });
    }
    for (const y of later.values()) out.push({ table, what: "added", whose: whose(y[1]), columns: [], before: null, after: y[1] });
  }
  return out;
}

/** The functions ran into something that never ends, and took the sandbox with them. */
export class EndlessFunctionError extends Error {}

export async function runCalls(sb: Sandbox, cat: AccessCatalog, pop: Population, calls: Call[]): Promise<CallResult[]> {
  if (!calls.length) return [];
  let answers;
  try {
    answers = await knock(sb, calls.map((c) => ({ role: ROLE[c.actor], claims: JSON.stringify(claims(c.actor)), read: true, sql: c.sql, watch: c.watch ?? undefined })), 25_000);
  } catch (e) {
    if (e instanceof SandboxTimeoutError) throw new EndlessFunctionError(e.message);
    throw e;
  }
  const seeded = new Map(pop.rows.map((r) => [`${r.table}|${JSON.stringify(cat.relations.find((t) => t.name === r.table)?.primaryKey.map((k) => r.data[k]))}`, r.world]));
  return calls.map((c, i): CallResult => {
    const x = answers[i];
    const outcome = !x.state ? "ran" : /^(?:42501|P0001|28000|PT\d{3})$/.test(x.state) ? "refused" : "failed";
    const effects = x.was && x.now ? effectsOf(cat, x.was as Snapshot, x.now as Snapshot) : [];
    // Rows without an owner column of their own belong to the world they were created in.
    for (const e of effects) {
      if (e.whose || !e.before) continue;
      const world = seeded.get(`${e.table}|${JSON.stringify(cat.relations.find((t) => t.name === e.table)?.primaryKey.map((k) => e.before![k]))}`);
      if (world === "owner" || world === "stranger") e.whose = world;
    }
    return { ...c, outcome, error: x.error ?? undefined, values: ((x.sample as unknown[] | null) ?? []).filter((v) => v !== null && v !== undefined), effects };
  });
}

/* ---------- What it means ---------- */

/** Every single value in a result, with the name it came under. */
function leaves(value: unknown, key = ""): [string, unknown][] {
  if (Array.isArray(value)) return value.flatMap((v) => leaves(v, key));
  if (value && typeof value === "object") return Object.entries(value).flatMap(([k, v]) => leaves(v, k));
  return [[key, value]];
}

interface Mark {
  table: string;
  column: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** How somebody appears to others on a profile, a ranking or a comment. */
const APPEARANCE = /^(?:(?:full|display|first|last|user|nick|given|family|author|sender|owner|member|creator)?_?name|username|handle|avatar(?:_?url)?|bio|headline|slug|color|colour|image(?:_?url)?|photo(?:_?url)?|logo(?:_?url)?)$/i;

interface Marks {
  /** Values of Alice's rows that this caller must not see, by value. */
  hidden: Map<string, Mark[]>;
  /** The same values where they are meant to be seen: a shop's address, the name on a profile. */
  open: Map<string, Mark[]>;
}

/** Values that only Alice's private rows hold: seeing one of them means seeing her data. */
function marksOf(cat: AccessCatalog, pop: Population, intents: TableIntent[], actor: "visitor" | "stranger"): Marks {
  const intentOf = new Map(intents.map((i) => [i.table, i]));
  const marks: Marks = { hidden: new Map(), open: new Map() };
  const others = new Set<string>();
  for (const row of pop.rows) {
    if (row.world === "owner" && row.state === "default") continue;
    // What Alice published is hers all the same, but an address on it does not make her address public.
    for (const [k, v] of Object.entries(row.data)) if (v !== null && typeof v !== "object" && (row.world !== "owner" || !sensitivity(k))) others.add(String(v));
  }
  for (const row of pop.rows) {
    if (row.world !== "owner" || row.state !== "default") continue;
    const r = cat.relations.find((t) => t.name === row.table);
    const i = intentOf.get(row.table);
    if (!r || !i) continue;
    const secret = expected(i, actor, "read", "default") === false ? null : new Set(privateColumns(r, i.sensitive));
    for (const c of r.columns) {
      const v = row.data[c.name];
      const amount = typeof v === "number" && v >= 100;
      if (!amount && (typeof v !== "string" || v.length < 4 || c.category === "D" || UUID.test(v))) continue;
      const value = String(v);
      if (others.has(value) || allowedValues(r, c.name).includes(value) || c.defaultExpr?.includes(`'${value}'`)) continue;
      const where = secret && !secret.has(c.name) ? marks.open : marks.hidden;
      where.set(value, [...(where.get(value) ?? []), { table: r.name, column: c.name }]);
    }
  }
  return marks;
}

const words = (table: string) => (table === ACCOUNTS ? "accounts" : table.replace(/_/g, " ").trim());
const list = (items: string[]) => (items.length < 2 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`);
const WHO: Record<"visitor" | "stranger", string> = { visitor: "Anyone on the internet, without logging in,", stranger: "Any signed-up user" };

/** Functions written for people without an account, or for somebody holding a link. */
const MEANT_OPEN = /public|share|leaderboard|ranking|top_|search|preview|by_slug|slug|lookup|guest|anonymous|embed|widget|invit|availab|exists?$|^(?:check|is|has|can)_/i;
/** Counters go up when anybody looks at something. */
const COUNTER = /count|views?|likes?|clicks?|downloads?|shares?|plays?|hits|visits?|votes?|usage|used|uses|opens|impressions|unread|is_read|seen|updated_?at|modified_?at|last_|_at$/i;
/** Rows that reach somebody because others cause them. */
const DELIVERED = /notif|alert|invit|request|message|mail|email/i;
/** Rows the server keeps about what happened. */
const BOOKKEEPING = /(?:^|_)logs?(?:$|_)|audit|histor|events?$|usage|stats?$|metric|session|daily|cache|queue|jobs?$|rate_?limit|snapshot|attempt/i;
/** Does the function look at who is calling? */
export const asksCaller = (fn: FunctionInfo) => /auth\s*\.\s*(?:uid|role|jwt|email)\s*\(|request\.jwt|current_setting\s*\(\s*'(?:role|request)/i.test(`${fn.body} ${fn.consults}`);

/** What people collect or spend. A function is handed the amount, so here every kind of it counts. */
const GAIN = /(?:^|_)(?:points?|credits?|balance|coins?|gems?|tokens?|xp|karma|quota|allowance|bonus|rewards?)(?:$|_(?!at$|id$|type$|status$))/i;
const gainColumns = (r: Relation) => [...new Set([...powerColumns(r), ...r.columns.filter((c) => c.category === "N" && GAIN.test(c.name) && !/used|spent|consumed/i.test(c.name)).map((c) => c.name)])];

/** Raised in the caller's own favour: a role they did not have, or more of what can be spent. */
function raised(cat: AccessCatalog, e: Effect, whose: "owner" | "stranger" = "stranger"): string[] {
  const r = cat.relations.find((t) => t.name === e.table);
  if (!r || e.whose !== whose) return [];
  const power = gainColumns(r);
  // Founding a team of your own makes you its owner, and that is how it should be.
  if (e.what === "added" && cat.memberTables.includes(r.name)) return [];
  if (e.what === "added") return power.filter((c) => typeof e.after![c] === "string" && POWERFUL.test(e.after![c] as string));
  if (e.what !== "changed") return [];
  return e.columns.filter((c) => {
    if (!power.includes(c)) return false;
    const [a, b] = [e.before![c], e.after![c]];
    if (typeof b === "number" || (typeof b === "string" && /^-?\d+(?:\.\d+)?$/.test(b))) return Number(b) > Number(a ?? 0);
    return b === true || (typeof b === "string" && b !== a);
  });
}

const ORDER: Record<Severity, number> = { critical: 0, high: 1, medium: 2 };

/** Turns what the calls did into findings, in the same shape as those about tables. */
export function findFunctionLeaks(cat: AccessCatalog, pop: Population, intents: TableIntent[], calls: CallResult[], judging: Judging = {}): { findings: Finding[]; accepted: Finding[] } {
  const { uncertain = new Set<string>(), openSignup, answers = {} } = judging;
  const findings: Finding[] = [];
  const accepted: Finding[] = [];
  const intentOf = new Map(intents.map((i) => [i.table, i]));
  const marks = { visitor: marksOf(cat, pop, intents, "visitor"), stranger: marksOf(cat, pop, intents, "stranger") };
  const push = (f: Omit<Finding, "id">) => {
    const id = `${f.table}:${f.kind}`;
    if (answers[id] === "keep") return void accepted.push({ ...f, id });
    const sure = answers[id] === "close" || (f.sure && !uncertain.has(f.table));
    const question = sure ? undefined : f.question === "signup" && openSignup !== true ? "signup" : "purpose";
    if (question === "signup" && openSignup === false) return;
    findings.push({ ...f, sure, question, id });
  };
  const isPrivate = (table: string) => table === ACCOUNTS || ["personal", "shared", "internal", "inbox"].includes(intentOf.get(table)?.class ?? "");

  for (const fn of cat.functions) {
    const mine = calls.filter((c) => c.fn === fn.label && c.outcome === "ran" && (c.actor === "visitor" || c.actor === "stranger"));
    if (!mine.length) continue;
    const seenTables = new Set(mentions(fn, cat).tables.map((t) => t.name));
    const code = uncomment(fn.body);
    const names = (column: string) => new RegExp(`(?<!\\w)${escape(column)}(?!\\w)`, "i").test(code);
    const wholeRows = /\*|to_jsonb?\s*\(|row_to_json|rowtype/i.test(code);
    // It turns Sam away and lets a visitor in: `owner <> auth.uid()` is neither true nor false without an account.
    const nullGap = (hits: CallResult[]) => asksCaller(fn) && hits.every((h) => h.actor === "visitor") && calls.some((c) => c.fn === fn.label && c.actor === "stranger" && c.about === "owner" && c.outcome === "refused");
    const causeOf = (hits: CallResult[]) => runsSql(fn)
      ? "It runs whatever SQL it is given, with its creator's rights, so no rule applies to it."
      : nullGap(hits)
        ? "The function turns other customers away, but its check says nothing about a caller without an account, so a visitor gets through."
      : asksCaller(fn)
        ? "The function runs with its creator's rights, so the rules on the tables are skipped, and its own check lets them through."
        : "The function runs with its creator's rights, so the rules on the tables are skipped, and it never asks who is calling.";
    const base = { table: fn.label, policies: [] as string[] };
    const best = (hits: CallResult[]) => (hits.some((h) => h.actor === "visitor") ? "visitor" : "stranger");
    // An id somebody has to be given first may be the invitation itself.
    const byLink = (hits: CallResult[]) => hits.every((h) => h.known === "row");
    // No id at all and every account gets the same: perhaps every account is a colleague.
    const everyAccount = (hits: CallResult[]) => hits.every((h) => h.actor === "stranger" && h.known === "nothing") && !runsSql(fn);
    const doubt = (hits: CallResult[]): Finding["question"] => (everyAccount(hits) ? "signup" : "purpose");
    // "admin_delete_message" without a look at who is calling is not a matter of taste.
    const staffOnly = /(?:^|_)admins?(?:_|$)/i.test(fn.name) && !asksCaller(fn);
    const settled = (hits: CallResult[], plain = false) => nullGap(hits) || staffOnly || (!byLink(hits) && (plain || !MEANT_OPEN.test(fn.name)) && (!everyAccount(hits) || openSignup === true));

    // Alice's data came back.
    const reads = mine
      .filter((c) => c.about === "owner")
      .map((c) => {
        const seen = new Map<string, Mark>();
        const { hidden, open } = marks[c.actor as "visitor" | "stranger"];
        for (const [k, v] of c.values.flatMap((x) => leaves(x))) {
          if ((typeof v !== "string" && typeof v !== "number") || c.given.includes(String(v))) continue;
          if (open.get(String(v))?.some((m) => seenTables.has(m.table))) continue;
          // An amount on its own could be a total: it has to be Alice's that was asked for.
          const all = (hidden.get(String(v)) ?? []).filter((m) => seenTables.has(m.table) && (typeof v === "string" || (c.known !== "nothing" && (!k || k === m.column))));
          // Different columns may hold the same made-up value: it is the one that the result or the code names.
          const m = all
            .map((x) => ({ x, fit: k === x.column ? 3 : names(x.column) ? 2 : wholeRows ? 1 : 0 }))
            .filter((y) => y.fit)
            .sort((a, b) => b.fit - a.fit || Number(Boolean(sensitivity(b.x.column))) - Number(Boolean(sensitivity(a.x.column))))[0]?.x;
          if (m) seen.set(`${m.table}.${m.column}`, m);
        }
        return { c, seen: [...seen.values()] };
      })
      .filter((x) => x.seen.some((m) => !APPEARANCE.test(m.column)));
    if (reads.length) {
      const hits = reads.map((x) => x.c);
      const seen = reads.flatMap((x) => x.seen).filter((m, i, all) => all.findIndex((y) => y.table === m.table && y.column === m.column) === i);
      const who = best(hits);
      const labels = [...new Set(seen.map((m) => sensitivity(m.column)).filter(Boolean))] as string[];
      const from = [...new Set(seen.filter((m) => !APPEARANCE.test(m.column)).map((m) => m.table))];
      const row = hits[0].values.flatMap((v) => (Array.isArray(v) ? v : [v])).find((v) => leaves(v).some(([, x]) => marks[who].hidden.has(String(x))));
      push({
        ...base,
        kind: "function_leak",
        cause: causeOf(hits),
        severity: labels.length ? "critical" : "high",
        title: `${WHO[who]} can read other people's ${list(from.slice(0, 3).map(words))}${labels.length ? `, including ${list(labels)},` : ""} by calling ${fn.label}.`,
        probes: hits.map((h) => h.id),
        actors: [...new Set(hits.map((h) => h.actor))],
        ops: ["read"],
        columns: [...new Set(seen.map((m) => m.column))],
        evidence: row && typeof row === "object" ? (row as Record<string, unknown>) : undefined,
        // Nobody publishes a list of addresses and bank accounts, whatever the function is called.
        sure: settled(hits, labels.length > 0 && hits.some((h) => h.known === "nothing")) && from.some((t) => intentOf.get(t)?.sure || labels.length > 0),
        question: doubt(hits),
      });
    }

    // Sam gave himself something.
    // Where the function looks at who is calling and decides by itself, it is a rule of the app: a
    // daily bonus, or the founder of a school who becomes its head. Picking the role or the amount is not.
    const picked = (c: CallResult, e: Effect, col: string) => {
      const [a, b] = [e.before?.[col], e.after?.[col]];
      return !asksCaller(fn) || c.given.includes(String(b)) || c.given.includes(String(Number(b) - Number(a ?? 0)));
    };
    const gains = mine.map((c) => ({ c, cols: c.effects.flatMap((e) => raised(cat, e).filter((col) => picked(c, e, col)).map((col) => ({ table: e.table, col }))) })).filter((x) => x.cols.length && fn.params.length);
    if (gains.length) {
      const cols = [...new Set(gains.flatMap((x) => x.cols.map((y) => y.col)))];
      // Without an account there is no "themselves", but the same call works for anybody.
      const handouts = mine.filter((c) => c.actor === "visitor" && c.about === "owner" && c.effects.some((e) => raised(cat, e, "owner").some((col) => cols.includes(col))));
      const who = handouts.length ? "visitor" : best(gains.map((g) => g.c));
      const whom = handouts.length ? "anybody" : "themselves";
      const calls_ = [...handouts, ...gains.map((g) => g.c)];
      const effect = gains[0].c.effects.find((e) => raised(cat, e).length)!;
      const rank = cols.find((c) => /role|admin|staff|moderator|permission|access|plan|tier|subscription|level|status/i.test(c) && typeof effect.after?.[c] !== "number");
      const value = rank ? effect.after?.[rank] : undefined;
      const admin = value === true || (typeof value === "string" && POWERFUL.test(value));
      // "Become a seller" may be a button in the app.
      const offered = rank !== undefined && !admin && !gains.some((g) => g.c.given.includes(String(value)));
      push({
        ...base,
        kind: "function_promotion",
        cause: causeOf(calls_),
        severity: admin || who === "visitor" ? "critical" : "high",
        title: admin ? `${WHO[who]} can make ${whom} an admin by calling ${fn.label}.` : rank ? `${WHO[who]} can set ${handouts.length ? "anybody's" : "their own"} ${words(rank)} to "${value}" by calling ${fn.label}.` : `${WHO[who]} can give ${whom} ${list(cols.map(words))} by calling ${fn.label}.`,
        probes: calls_.map((c) => c.id),
        actors: [...new Set(calls_.map((c) => c.actor))],
        ops: [effect.what === "added" ? "add" : "change"],
        columns: cols,
        evidence: effect.after ?? undefined,
        sure: !offered && !MEANT_OPEN.test(fn.name) && !/redeem|claim|purchase|buy|checkout|spin/i.test(fn.name),
        question: "purpose",
      });
    }

    // Something of Alice's is different now.
    const gainsOf = (table: string) => (table === ACCOUNTS ? [] : gainColumns(cat.relations.find((t) => t.name === table)!));
    const harms = mine
      .filter((c) => c.about === "owner")
      .map((c) => ({ c, effects: c.effects.filter((e) => e.whose === "owner" && e.what !== "added" && !(e.what === "changed" && e.columns.length > 0 && e.columns.every((x) => COUNTER.test(x) && !gainsOf(e.table).includes(x)))) }))
      .filter((x) => x.effects.length);
    // Handing out credit to anybody is one mistake, whoever gets it.
    const told = gains.length > 0 && harms.every((h) => h.effects.every((e) => e.what === "changed" && gains.some((g) => g.cols.some((x) => x.table === e.table))));
    if (harms.length && !told) {
      const hits = harms.map((h) => h.c);
      const who = best(hits);
      const effects = harms[0].effects;
      // Marks what is overdue, refreshes a total, empties a queue: nobody can choose whom it hits or what it writes.
      const chore = !runsSql(fn) && (hits.every((h) => !h.given.length) || harms.every((h) => h.effects.every((e) => BOOKKEEPING.test(e.table))) || (/refresh|re?calc|recompute|resync|sync_|rebuild|update_\w*(?:stat|total|count|average|rating)/i.test(fn.name) && harms.every((h) => h.effects.every((e) => e.what === "changed"))));
      const verbs = [...new Set(harms.flatMap((h) => h.effects.map((e) => (e.what === "deleted" ? "delete" : "change"))))].sort();
      const tables = [...new Set(harms.flatMap((h) => h.effects.map((e) => e.table)))];
      push({
        ...base,
        kind: "function_tamper",
        cause: causeOf(hits),
        severity: chore ? "medium" : who === "visitor" ? "critical" : "high",
        title: runsSql(fn) ? `${WHO[who]} can run any SQL in the database by calling ${fn.label}.` : `${WHO[who]} can ${list(verbs)} other people's ${list(tables.slice(0, 3).map(words))} by calling ${fn.label}.`,
        probes: hits.map((h) => h.id),
        actors: [...new Set(hits.map((h) => h.actor))],
        ops: verbs as Finding["ops"],
        columns: [...new Set(effects.flatMap((e) => e.columns))],
        evidence: effects[0].after ?? effects[0].before ?? undefined,
        // On content everybody sees, a change by others may be how the app works.
        sure: Boolean(runsSql(fn)) || (settled(hits) && !chore && harms.some((h) => h.effects.some((e) => isPrivate(e.table) || e.columns.some((x) => gainsOf(e.table).includes(x))))),
        question: chore ? "purpose" : doubt(hits),
      });
    }

    // Something new exists that says it is Alice's.
    const words_ = fn.params.some((p) => (p.category === "S" || p.category === "N") && !SECRET.test(plainName(p.name)) && !PERSON.test(plainName(p.name)) && !/_?id$|limit|offset|page|days?$/i.test(plainName(p.name)));
    const forged = asksCaller(fn) || !words_
      ? []
      : mine.filter((c) => c.about === "owner" && c.given.includes(PEOPLE.owner.id)).map((c) => ({ c, tables: [...new Set(c.effects.filter((e) => e.what === "added" && e.whose === "owner" && !BOOKKEEPING.test(e.table)).map((e) => e.table))] })).filter((x) => x.tables.length);
    if (forged.length && !gains.length && !harms.length) {
      const hits = forged.map((x) => x.c);
      const who = best(hits);
      const table = forged[0].tables[0];
      const row = hits[0].effects.find((e) => e.what === "added" && e.table === table)!.after!;
      const delivered = DELIVERED.test(table);
      push({
        ...base,
        kind: "function_forge",
        cause: causeOf(hits),
        severity: "medium",
        title: delivered ? `${WHO[who]} can create ${words(table)} for other people by calling ${fn.label}.` : `${WHO[who]} can create ${words(table)} in somebody else's name by calling ${fn.label}.`,
        probes: hits.map((h) => h.id),
        actors: [...new Set(hits.map((h) => h.actor))],
        ops: ["add"],
        columns: [],
        evidence: row,
        sure: !delivered && !MEANT_OPEN.test(fn.name) && isPrivate(table),
        question: "purpose",
      });
    }
  }
  const echo = (f: Finding) => f.kind === "function_leak" && !f.columns.some((c) => sensitivity(c)) && findings.some((x) => x.table === f.table && x.kind === "function_tamper" && (x.sure || !f.sure));
  const kept = findings.filter((f) => !echo(f));
  kept.sort((a, b) => Number(b.sure) - Number(a.sure) || ORDER[a.severity] - ORDER[b.severity] || a.table.localeCompare(b.table));
  return { findings: kept, accepted };
}

/** Did the call do its work: hand something over, or change something? */
export const worked = (c: CallResult | undefined) => Boolean(c && c.outcome === "ran" && (c.effects.length > 0 || c.values.length > 0));

/**
 * Calls the app may rely on today: people about their own rows, and the server about anybody's.
 * Whatever hands out roles or credit is not among them.
 */
export function legitimateCalls(calls: CallResult[], findings: Finding[], accepted: Finding[]): Set<string> {
  const cheats = new Set(findings.filter((f) => f.kind === "function_promotion").map((f) => f.table));
  // Hands everybody's rows to whoever asks: a report for the people who run the app, not for Alice.
  const everything = new Set(findings.filter((f) => f.kind === "function_leak").map((f) => f.table));
  const legit = new Set<string>();
  for (const c of calls) {
    if (!worked(c)) continue;
    if (c.actor === "server") legit.add(c.id);
    // Nothing in the call says whose rows are meant, so it is housekeeping: only the server does that.
    else if (c.actor === "owner" && !cheats.has(c.fn) && !(c.known === "nothing" && (everything.has(c.fn) || c.effects.some((e) => e.whose === "stranger")))) legit.add(c.id);
  }
  for (const f of accepted) for (const id of f.probes) legit.add(id);
  return legit;
}

/** Tables with an owner that a stranger reached through a function: worth asking what they are for. */
export function reachedByCalls(cat: AccessCatalog, pop: Population, calls: CallResult[]): Set<string> {
  const out = new Set<string>();
  const holders = new Map<string, string[]>();
  for (const r of pop.rows) if (r.world === "owner") for (const v of Object.values(r.data)) if (typeof v === "string" && v.length >= 4 && !UUID.test(v)) holders.set(v, [...(holders.get(v) ?? []), r.table]);
  for (const c of calls) {
    if (c.actor !== "visitor" && c.actor !== "stranger") continue;
    for (const e of c.effects) if (e.whose === "owner" && cat.relations.some((r) => r.name === e.table)) out.add(e.table);
    for (const [, v] of c.values.flatMap((x) => leaves(x))) if (typeof v === "string" && !c.given.includes(v)) for (const t of holders.get(v) ?? []) out.add(t);
  }
  return out;
}
