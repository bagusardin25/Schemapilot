import type { ColumnInfo } from "../engine/introspect";
import type { Sandbox } from "../sandbox/client";
import { quoteIdent } from "../sql/ast";
import { PEOPLE } from "./supabase-shim";
import type { AccessCatalog, Relation } from "./types";

/**
 * Fills the rebuilt project with two customers who have nothing to do with each other. Every
 * row of Alice's world points only at Alice's rows, and the same for Sam's, so any time Sam
 * reaches one of Alice's rows it is because the rules let a stranger through.
 */

export type World = "owner" | "stranger";
export type RowState = "default" | "published";

export interface SeededRow {
  table: string;
  /** teammate: the membership row of an ordinary member of Alice's team. */
  world: World | "teammate";
  state: RowState;
  data: Record<string, unknown>;
}

export interface Population {
  rows: SeededRow[];
  /** Tables that could not be filled, with PostgreSQL's reason. */
  skipped: { table: string; error: string }[];
  /** The column values that make a row public, read from the table's own rules. */
  publishing: Map<string, Record<string, unknown>>;
}

const unquote = (s: string) => s.replace(/^public\./, "").replace(/^"|"$/g, "").replace(/""/g, '"');
const literal = (s: string) => `'${s.replace(/'/g, "''")}'`;

/** What a new customer is, in the words projects use for it. */
const ORDINARY = /user|member|customer|client|viewer|guest|patient|student|basic|free|buyer|reader|regular|normal|default|parent|citizen|player|public|follower|subscriber|seller|author|creator/i;
const ROLE_COLUMN = /(?:^|_)role$/i;
export const POWERFUL = /admin|owner|super|staff|moderator|root|manager/i;
const EMPTY_BY_DEFAULT = /(?:deleted|archived|revoked|banned|cancell?ed|blocked|suspended|rejected|failed|used|consumed|error|parent)(?:_?(?:at|on|by|id|reason|message))?$/i;

/** Values a CHECK constraint lists for a column: CHECK (status = ANY (ARRAY['a'::text, …])). */
export function checkList(r: Relation, column: string): string[] {
  for (const k of r.constraints) {
    if (k.type !== "c" || !k.columns.includes(column) || !/ARRAY\[|=\s*'/i.test(k.def)) continue;
    const vals = [...k.def.matchAll(/'((?:[^']|'')*)'::/g)].map((m) => m[1].replace(/''/g, "'"));
    if (vals.length) return [...new Set(vals)];
  }
  return [];
}

/**
 * What turns a private row into a public one, taken from the read rules: `is_public` or
 * `status = 'published'` in a rule that also applies to visitors.
 */
function publishingValues(r: Relation): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const p of r.policies) {
    if (!p.using || (p.command !== "SELECT" && p.command !== "ALL")) continue;
    // Conditions of the row itself; what a sub-query says about other tables is not its business.
    const own = p.using.replace(/\(\s*SELECT\s+auth\.\w+\(\)[^)]*\)/gi, "uid").replace(/\(\s*SELECT\b[\s\S]*$/i, "");
    for (const c of r.columns) {
      const name = `"?${c.name.replace(/[$]/g, "\\$&")}"?`;
      if (c.category === "B" && new RegExp(`(?:^|[(\\s])${name}(?:\\s*=\\s*true|\\s*[)]|\\s+(?:AND|OR)|\\s*$)`, "i").test(own) && !new RegExp(`NOT\\s+\\(?${name}|${name}\\s*=\\s*false`, "i").test(own)) out[c.name] = true;
      const eq = new RegExp(`${name}\\)?(?:::\\w+)?\\s*=\\s*'((?:[^']|'')*)'::`, "i").exec(own) ?? new RegExp(`${name}\\)?(?:::\\w+)?\\s*=\\s*ANY\\s*\\(+ARRAY\\['((?:[^']|'')*)'::`, "i").exec(own);
      if (eq && (c.category === "S" || c.category === "E")) out[c.name] = eq[1].replace(/''/g, "'");
      if (c.category === "D" && new RegExp(`${name}\\s+IS\\s+NOT\\s+NULL`, "i").test(own)) out[c.name] = "2026-01-15T09:00:00Z";
    }
  }
  return out;
}

/** The same columns set so that the row is not public yet. */
function hiddenValues(r: Relation, publish: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, v] of Object.entries(publish)) {
    const c = r.columns.find((x) => x.name === name)!;
    if (c.category === "B") out[name] = false;
    else if (c.category === "D") out[name] = null;
    else {
      const other = (c.enumLabels?.length ? c.enumLabels : checkList(r, name)).filter((x) => x !== v);
      out[name] = other.find((x) => /draft|pending|hidden|private|inactive|new/i.test(x)) ?? other[0] ?? (v === "draft" ? "pending" : "draft");
    }
  }
  return out;
}

const uuidFor = (table: string, world: World, state: RowState) => {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (const ch of `${table}|${state}`) {
    h1 = Math.imul(h1 ^ ch.charCodeAt(0), 0x01000193) >>> 0;
    h2 = Math.imul(h2 + ch.charCodeAt(0), 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}-0000-4000-8000-${world === "owner" ? "a" : "b"}${h2.toString(16).padStart(11, "0")}`;
};

/** A role list without an ordinary customer in it: everybody listed here works for the app. */
function staffOnly(t: Relation): boolean {
  const role = t.columns.find((c) => ROLE_COLUMN.test(c.name) && c.notNull && !c.defaultExpr);
  if (!role || !t.userColumns.length) return false;
  const values = role.enumLabels?.length ? role.enumLabels : checkList(t, role.name);
  return values.length > 0 && !values.some((v) => ORDINARY.test(v));
}

/** Values that look like the real thing for the columns people worry about most: [name, Alice's, Sam's]. */
const TELLING: [RegExp, string, string][] = [
  [/diagnos/i, "Type 2 diabetes", "Migraine"],
  [/prescription|medication/i, "Metformin 500 mg", "Ibuprofen 400 mg"],
  [/allerg/i, "Penicillin", "Pollen"],
  [/^iban$/i, "GB82 WEST 1234 5698 7654 32", "DE89 3704 0044 0532 0130 00"],
  [/bank_?name/i, "Example Bank", "Sample Savings"],
  [/account_?holder/i, "Alice Tan", "Sam Reed"],
  [/last_?(?:4|four)/i, "4242", "1881"],
  [/company|organi[sz]ation_?name/i, "Tan Studio", "Reed & Co"],
];

function textValue(c: ColumnInfo, r: Relation, world: World, state: RowState, who: { email: string; name: string } = PEOPLE[world]): string {
  const n = c.name;
  const allowed = c.enumLabels?.length ? c.enumLabels : checkList(r, n);
  if (allowed.length) return (ROLE_COLUMN.test(n) ? allowed.find((v) => ORDINARY.test(v)) : undefined) ?? allowed.find((v) => !POWERFUL.test(v)) ?? allowed[0];
  const telling = TELLING.find(([name]) => name.test(n));
  if (telling && who === PEOPLE[world]) return telling[world === "owner" ? 1 : 2].slice(0, c.maxLength ?? 200);
  const tag = `${world === "owner" ? "a" : "s"}${state === "published" ? "2" : "1"}`;
  const v = /e_?mail/i.test(n)
    ? who.email
    : /phone|mobile|whatsapp|tel(?:ephone)?$/i.test(n)
      ? world === "owner" ? "+1 555 0100" : "+1 555 0199"
      : /password|secret|token|api_?key|hash$/i.test(n)
        ? `demo-${tag}-not-a-real-secret`
        : /(?:first|given)_?name/i.test(n)
          ? who.name.split(" ")[0]
          : /last_?name|surname/i.test(n)
            ? who.name.split(" ")[1]
            : /^(?:full_?|display_?|user_?|customer_?|client_?|patient_?|student_?|contact_?|recipient_?)?name$/i.test(n)
              ? who.name
              : /address|street/i.test(n)
                ? world === "owner" ? "12 Sample Street" : "98 Other Road"
                : /city/i.test(n)
                  ? "Springfield"
                  : /country/i.test(n)
                    ? "US"
                    : /currency/i.test(n)
                      ? "USD"
                      : /url|link|avatar|image|photo|website/i.test(n)
                        ? `https://example.com/${tag}`
                        : /colou?r/i.test(n)
                          ? "#336699"
                          : /slug|code|handle|username|sku|number|reference|_id$|^id$|^key$/i.test(n)
                            ? `demo-${tag}`
                            : /role|status|state|type|kind|category|level|tier|plan/i.test(n)
                              ? state === "published" ? "published" : "draft"
                              : `${who.name.split(" ")[0]}'s ${n.replace(/_/g, " ")}`;
  return c.maxLength ? v.slice(0, c.maxLength) : v;
}

function valueFor(c: ColumnInfo, r: Relation, world: World, state: RowState, who: { email: string; name: string } = PEOPLE[world]): unknown {
  switch (c.category) {
    case "N":
      if (/rating|score|stars/i.test(c.name)) return 4;
      if (/lat/i.test(c.name)) return 1;
      return /amount|total|price|balance|salary|cost|budget|revenue/i.test(c.name) ? (world === "owner" ? 250 : 40) : world === "owner" ? 1 : 2;
    case "B":
      return false;
    case "D":
      if (c.baseType === "date") return world === "owner" ? "2026-01-15" : "2026-02-20";
      if (/^time/.test(c.baseType) && !/stamp/.test(c.baseType)) return "09:30:00";
      return /expir|valid_until|ends?_|due/i.test(c.name) ? "2030-01-01T00:00:00Z" : world === "owner" ? "2026-01-15T09:00:00Z" : "2026-02-20T09:00:00Z";
    case "T":
      return "1 hour";
    case "I":
      return world === "owner" ? "192.0.2.10" : "192.0.2.20";
    case "A":
      return /^_(?:uuid|text)$/.test(c.baseType) && /user|member|participant|shared|collaborator|editor|viewer/i.test(c.name) ? [PEOPLE[world].id] : [];
    case "E":
    case "S":
      return textValue(c, r, world, state, who);
    default:
      if (c.baseType === "uuid") return uuidFor(`${r.name}.${c.name}`, world, state);
      if (/^json/.test(c.baseType)) return {};
      if (c.baseType === "bytea") return "\\x64656d6f";
      if (c.enumLabels?.length) return textValue(c, r, world, state);
      return null;
  }
}

/** Parents before children; a cycle is broken wherever it closes. */
function insertOrder(tables: Relation[]): Relation[] {
  const byName = new Map(tables.map((t) => [t.name, t]));
  const seen = new Set<string>();
  const out: Relation[] = [];
  const visit = (t: Relation) => {
    if (seen.has(t.name)) return;
    seen.add(t.name);
    for (const k of t.constraints) {
      const parent = k.type === "f" && k.refTable ? byName.get(unquote(k.refTable)) : undefined;
      if (parent) visit(parent);
    }
    out.push(t);
  };
  tables.forEach(visit);
  return out;
}

export async function populate(sb: Sandbox, cat: AccessCatalog): Promise<Population> {
  const tables = insertOrder(cat.relations.filter((r) => r.kind === "table"));
  const rows: SeededRow[] = [];
  const skipped: Population["skipped"] = [];
  const publishing = new Map<string, Record<string, unknown>>();
  const find = (table: string, world: World) => rows.find((r) => r.table === table && r.world === world && r.state === "default");

  // Everybody signs up the way the app does it, with the project's own triggers running, so
  // Alice and Sam get exactly the profile and role a new customer gets. The administrator comes
  // first because some projects promote their first account.
  for (const p of [PEOPLE.admin, PEOPLE.owner, PEOPLE.stranger, PEOPLE.teammate]) {
    const [first, last] = p.name.split(" ");
    const meta = { full_name: p.name, name: p.name, first_name: first, last_name: last, username: `${first.toLowerCase()}_demo`, display_name: p.name };
    const signUp = `INSERT INTO auth.users (id, email, role, aud, raw_user_meta_data, raw_app_meta_data, email_confirmed_at) VALUES (${literal(p.id)}, ${literal(p.email)}, 'authenticated', 'authenticated', ${literal(JSON.stringify(meta))}, '{"provider":"email"}', now()) ON CONFLICT DO NOTHING`;
    await sb.exec(signUp).catch(() => sb.exec(`SET session_replication_role = replica; ${signUp}; SET session_replication_role = origin;`));
  }

  // `replica` switches triggers and foreign keys off for the setup only; they are back on for the probes.
  await sb.exec("SET session_replication_role = replica");
  try {
    const power = (t: Relation) => cat.powerTables.includes(t.name) || staffOnly(t);
    const insert = async (t: Relation, world: World, state: RowState, overrides: Record<string, unknown> = {}): Promise<SeededRow> => {
      const person = power(t) ? PEOPLE.admin : PEOPLE[world];
      if (state === "default" && t.owner?.kind === "direct") {
        // Signing up may already have created it.
        const made = await sb.query<{ row: Record<string, unknown> }>(`SELECT to_jsonb(t.*) AS row FROM ${t.qualified} t WHERE t.${quoteIdent(t.owner.column)}::text = ${literal(person.id)} LIMIT 1`);
        if (made.rows.length) {
          const row: SeededRow = { table: t.name, world, state, data: made.rows[0].row };
          rows.push(row);
          return row;
        }
      }
      const data: Record<string, unknown> = {};
      const fkOf = (col: string) => t.constraints.find((k) => k.type === "f" && k.columns.includes(col));
      const inUnique = (col: string) => t.uniqueColumns.includes(col);
      for (const c of t.columns) {
        if (c.generated || c.identity) continue;
        if (t.userColumns.includes(c.name)) {
          data[c.name] = person.id;
          continue;
        }
        const fk = fkOf(c.name);
        if (fk?.refTable) {
          const target = unquote(fk.refTable);
          const ref = fk.refTable === "auth.users" ? person.id : target === t.name ? null : find(target, world)?.data[fk.refColumns?.[fk.columns.indexOf(c.name)] ?? "id"];
          if (ref !== undefined && ref !== null) data[c.name] = ref;
          else if (c.notNull) data[c.name] = valueFor(c, t, world, state, person);
          continue;
        }
        if (c.name in overrides) continue;
        // The database's own default is what the app gets, so it wins wherever it says something.
        if (c.defaultExpr && !/^NULL\b/i.test(c.defaultExpr) && !/e_?mail|phone/i.test(c.name)) continue;
        if (!c.notNull && EMPTY_BY_DEFAULT.test(c.name)) continue;
        let v = valueFor(c, t, world, state, person);
        if (typeof v === "string" && c.category === "S" && inUnique(c.name) && !checkList(t, c.name).length) {
          const tag = `-${world === "owner" ? "a" : "s"}${state === "published" ? 2 : 1}`;
          if (!v.endsWith(tag) && !/@/.test(v)) v = `${v.slice(0, (c.maxLength ?? 200) - tag.length)}${tag}`;
          else if (state === "published" && /@/.test(v)) v = v.replace("@", "+2@");
        }
        if (v === null && !c.notNull) continue;
        data[c.name] = v;
      }
      for (const [k, v] of Object.entries(overrides)) data[k] = v;
      const cols = Object.keys(data);
      const sql = cols.length
        ? `INSERT INTO ${t.qualified} (${cols.map(quoteIdent).join(", ")}) SELECT ${cols.map(quoteIdent).join(", ")} FROM jsonb_populate_record(NULL::${t.qualified}, ${literal(JSON.stringify(data))}) RETURNING to_jsonb(${t.qualified}.*) AS row`
        : `INSERT INTO ${t.qualified} DEFAULT VALUES RETURNING to_jsonb(${t.qualified}.*) AS row`;
      const res = await sb.query<{ row: Record<string, unknown> }>(sql);
      const row: SeededRow = { table: t.name, world, state, data: res.rows[0].row };
      rows.push(row);
      return row;
    };

    for (const t of tables) {
      const publish = publishingValues(t);
      const hidden = hiddenValues(t, publish);
      for (const world of ["owner", "stranger"] as const) {
        if (power(t) && world === "stranger") continue;
        try {
          await insert(t, world, "default", hidden);
        } catch (e) {
          const err = e as Error & { code?: string };
          // A CHECK the generator cannot satisfy: it says nothing about access, so it is dropped here.
          if (err.code === "23514") {
            for (const k of t.constraints.filter((x) => x.type === "c")) await sb.exec(`ALTER TABLE ${t.qualified} DROP CONSTRAINT IF EXISTS ${quoteIdent(k.name)}`);
            try {
              await insert(t, world, "default", hidden);
              continue;
            } catch (e2) {
              if (world === "owner") skipped.push({ table: t.name, error: (e2 as Error).message });
              continue;
            }
          }
          if (world === "owner") skipped.push({ table: t.name, error: err.message });
        }
      }
      if (!power(t) && find(t.name, "owner") && Object.keys(publish).length) {
        publishing.set(t.name, publish);
        await insert(t, "owner", "published", publish).catch(() => publishing.delete(t.name));
      }
    }

    // Alice's teammate: same teams, no rows of their own, and no say in who runs the team.
    for (const name of cat.memberTables) {
      const t = tables.find((x) => x.name === name);
      const base = find(name, "owner");
      if (!t || !base || t.owner?.kind !== "direct") continue;
      const copy: Record<string, unknown> = { ...base.data, [t.owner.column]: PEOPLE.teammate.id };
      const role = t.columns.find((c) => ROLE_COLUMN.test(c.name));
      if (role) {
        const ranks = role.enumLabels?.length ? role.enumLabels : checkList(t, role.name);
        const plain = ranks.filter((v) => !POWERFUL.test(v));
        if (ranks.length ? plain.length : POWERFUL.test(String(copy[role.name] ?? ""))) copy[role.name] = plain.find((v) => ORDINARY.test(v)) ?? plain[0] ?? "member";
      }
      for (const c of t.columns) if (c.generated || c.identity || (t.primaryKey.includes(c.name) && t.primaryKey.length === 1 && c.defaultExpr)) delete copy[c.name];
      const cols = Object.keys(copy);
      await sb
        .query<{ row: Record<string, unknown> }>(`INSERT INTO ${t.qualified} (${cols.map(quoteIdent).join(", ")}) SELECT ${cols.map(quoteIdent).join(", ")} FROM jsonb_populate_record(NULL::${t.qualified}, ${literal(JSON.stringify(copy))}) RETURNING to_jsonb(${t.qualified}.*) AS row`)
        .then((made) => rows.push({ table: name, world: "teammate", state: "default", data: made.rows[0].row }))
        .catch(() => undefined);
    }
  } finally {
    await sb.exec("SET session_replication_role = origin");
  }
  return { rows, skipped, publishing };
}
