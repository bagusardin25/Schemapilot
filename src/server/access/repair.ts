import type { Sandbox } from "../sandbox/client";
import { quoteIdent } from "../sql/quote";
import { splitStatements } from "../sql/parser";
import { readCatalog, teamOf } from "./catalog";
import { findLeaks } from "./findings";
import { buildCalls, findFunctionLeaks, runCalls, worked, type CallResult } from "./functions";
import { appliesTo, covers, expected, misnamedServerRule, privateColumns } from "./intent";
import type { Population } from "./populate";
import { buildProbes, powerColumns, runProbes } from "./probes";
import type { AccessCatalog, Finding, Judging, Op, OwnerPath, Probe, ProbeResult, Relation, TableFix, TableIntent } from "./types";

/** Everything known about the project before a fix. */
export interface AccessState {
  sb: Sandbox;
  cat: AccessCatalog;
  pop: Population;
  intents: TableIntent[];
  results: ProbeResult[];
  findings: Finding[];
  judging: Judging;
  /** Ids of the probes that have to keep working: what the app does legitimately today. */
  legit: Set<string>;
  /** The same for functions the API offers. */
  calls: CallResult[];
  legitCalls: Set<string>;
}

const literal = (v: unknown) => (typeof v === "boolean" ? String(v) : `'${String(v).replace(/'/g, "''")}'`);

/** Runs `fn` inside a transaction that is always undone. DDL in PostgreSQL is transactional, so whole fixes can be tried on. */
export async function trial<T>(sb: Sandbox, fn: () => Promise<T>): Promise<T> {
  await sb.exec("BEGIN");
  try {
    return await fn();
  } finally {
    await sb.exec("ROLLBACK");
  }
}

/** Runs something inside the open transaction and undoes it, errors included. */
export async function attempt<T>(sb: Sandbox, fn: () => Promise<T>): Promise<T> {
  await sb.exec("SAVEPOINT sp_try");
  try {
    return await fn();
  } finally {
    await sb.exec("ROLLBACK TO SAVEPOINT sp_try; RELEASE SAVEPOINT sp_try");
  }
}

/**
 * What the app may rely on today, and therefore has to survive the fix: owners and teammates
 * reaching their own rows, everybody reaching what is meant to be public or was left open on
 * purpose (`accepted`), and the server reaching everything. Writes that only worked through a
 * rule meant for the server do not count.
 */
export async function legitimateProbes(sb: Sandbox, cat: AccessCatalog, pop: Population, intents: TableIntent[], results: ProbeResult[], findings: Finding[], accepted: Finding[] = []): Promise<Set<string>> {
  const intentOf = new Map(intents.map((i) => [i.table, i]));
  const relOf = new Map(cat.relations.map((r) => [r.name, r]));
  const legit = new Set<string>();
  const leakyViews = new Set(findings.filter((f) => f.kind === "view_bypass").map((f) => f.table));
  for (const x of results) {
    if (x.outcome !== "allowed" || x.promote || x.join) continue;
    const r = relOf.get(x.table)!;
    if (x.actor === "server") {
      legit.add(x.id);
      continue;
    }
    if (r.kind === "view") {
      if (x.rows > 0 && (x.actor === "owner" || !leakyViews.has(r.name))) legit.add(x.id);
      continue;
    }
    const intent = intentOf.get(r.name);
    if (!intent) continue;
    if (x.actor === "owner" || x.actor === "teammate") {
      if (x.actor === "teammate" && intent.class !== "shared") continue;
      const theirs = r.owner && intent.class !== "internal" && intent.class !== "inbox";
      if (theirs || expected(intent, "stranger", x.op, x.state)) legit.add(x.id);
    } else if (expected(intent, x.actor, x.op, x.state)) legit.add(x.id);
  }

  const misnamed = cat.relations.flatMap((r) => (r.rls ? r.policies.filter(misnamedServerRule).map((p) => ({ r, p })) : []));
  if (misnamed.length) {
    const tables = new Set(misnamed.map((m) => m.r.name));
    const again = await trial(sb, async () => {
      for (const { r, p } of misnamed) await sb.exec(`ALTER POLICY ${quoteIdent(p.name)} ON ${r.qualified} TO service_role`);
      return runProbes(sb, cat, results.filter((x) => tables.has(x.table) && (x.actor === "owner" || x.actor === "teammate") && legit.has(x.id)));
    });
    for (const x of again) if (x.outcome !== "allowed" && x.op !== "read") legit.delete(x.id);
  }
  for (const f of accepted) for (const id of f.probes) legit.add(id);
  return legit;
}

/** The condition "this row belongs to the caller", plus the helper it needs. */
export function ownerCondition(r: Relation, path: OwnerPath, cat: AccessCatalog, alias?: string): { sql: string; helpers: string[] } {
  const col = (name: string) => `${alias ? `${alias}.` : ""}${quoteIdent(name)}`;
  const typeOf = (rel: Relation | undefined, name: string) => rel?.columns.find((c) => c.name === name);
  if (path.kind === "direct") {
    const text = typeOf(r, path.column)?.category === "S";
    return { sql: `(SELECT auth.uid())${text ? "::text" : ""} = ${col(path.column)}`, helpers: [] };
  }
  if (path.kind === "member") {
    // A rule that reads the membership table directly can end up asking itself for permission
    // forever; a small definer function breaks the circle.
    const m = cat.relations.find((x) => x.name === path.memberTable)!;
    const type = typeOf(m, path.memberColumn)?.type ?? "uuid";
    const fn = `private.${quoteIdent(`my_${path.memberTable}_${path.memberColumn}s`.slice(0, 60))}`;
    const userText = typeOf(m, path.memberUser)?.category === "S";
    return {
      sql: `${col(path.column)} IN (SELECT ${fn}())`,
      helpers: [
        "CREATE SCHEMA IF NOT EXISTS private",
        "GRANT USAGE ON SCHEMA private TO authenticated",
        `CREATE OR REPLACE FUNCTION ${fn}() RETURNS SETOF ${type} LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$ SELECT m.${quoteIdent(path.memberColumn)} FROM ${m.qualified} m WHERE m.${quoteIdent(path.memberUser)} = (SELECT auth.uid())${userText ? "::text" : ""} $$`,
        `REVOKE ALL ON FUNCTION ${fn}() FROM PUBLIC, anon`,
        `GRANT EXECUTE ON FUNCTION ${fn}() TO authenticated`,
      ],
    };
  }
  const parent = cat.relations.find((x) => x.name === path.parent)!;
  const a = alias ? `${alias}p` : "p";
  const inner = ownerCondition(parent, path.path, cat, a);
  const self = alias ? col(path.column) : `${r.qualified}.${quoteIdent(path.column)}`;
  return { sql: `EXISTS (SELECT 1 FROM ${parent.qualified} ${a} WHERE ${a}.${quoteIdent(path.parentColumn)} = ${self} AND ${inner.sql})`, helpers: inner.helpers };
}

/**
 * Who may add people to a team: its members, and whoever created it, so that a new team can get
 * its first member. Null when the table does not say which team a row belongs to.
 */
export function inviteCondition(r: Relation, cat: AccessCatalog): { sql: string; helpers: string[] } | null {
  const link = teamOf(r, cat);
  if (!link || r.owner?.kind !== "direct") return null;
  const { sql, helpers } = ownerCondition(r, { kind: "member", column: link.column, memberTable: r.name, memberColumn: link.column, memberUser: r.owner.column }, cat);
  if (link.team.owner?.kind !== "direct") return { sql, helpers };
  const founder = ownerCondition(link.team, link.team.owner, cat, "p").sql;
  return { sql: `${sql} OR EXISTS (SELECT 1 FROM ${link.team.qualified} p WHERE p.${quoteIdent(link.teamColumn)} = ${r.qualified}.${quoteIdent(link.column)} AND ${founder})`, helpers };
}

const human = (t: string) => t.replace(/_/g, " ");

function ownerPolicy(r: Relation, op: Op, condition: string, shared: boolean): string {
  const whose = shared ? "their team's" : "their own";
  const who = shared ? "Members" : "Owners";
  const verb: Record<Op, string> = { read: "read", change: "change", delete: "delete", add: "add" };
  const name = quoteIdent(`${who} can ${verb[op]} ${whose} ${human(r.name)}`.slice(0, 63));
  const body: Record<Op, string> = {
    read: `FOR SELECT TO authenticated USING (${condition})`,
    change: `FOR UPDATE TO authenticated USING (${condition}) WITH CHECK (${condition})`,
    delete: `FOR DELETE TO authenticated USING (${condition})`,
    add: `FOR INSERT TO authenticated WITH CHECK (${condition})`,
  };
  return `CREATE POLICY ${name} ON ${r.qualified} ${body[op]}`;
}

/**
 * The rule-based repair of one table. Every step is decided by trying it: which rules let the
 * stranger in is found by leaving each one alone on the table, and which access has to be given
 * back is whatever legitimate probe stopped working.
 */
export async function repairWithRules(state: AccessState, table: string): Promise<TableFix | null> {
  const { sb, pop, intents, legit } = state;
  const findings = state.findings.filter((f) => f.table === table && f.sure);
  const intent = intents.find((i) => i.table === table);
  if (!findings.length) return null;
  const kinds = new Set(findings.map((f) => f.kind));
  const statements: string[] = [];
  const notes: string[] = [];

  if (kinds.has("view_bypass")) {
    const v = state.cat.relations.find((r) => r.name === table)!;
    return { table, statements: [`ALTER VIEW ${v.qualified} SET (security_invoker = on)`], summary: "The view now follows the rules of the tables behind it.", author: "rules", model: "rule-engine" };
  }
  if (!intent) return null;

  await trial(sb, async () => {
    let cat = state.cat;
    let rel = cat.relations.find((r) => r.name === table)!;
    const apply = async (sql: string) => {
      await sb.exec(sql);
      if (!statements.includes(sql)) statements.push(sql);
    };
    const refresh = async () => {
      cat = await readCatalog(sb);
      rel = cat.relations.find((r) => r.name === table)!;
    };
    const probe = async (): Promise<ProbeResult[]> => runProbes(sb, cat, buildProbes(cat, pop).filter((p) => p.table === table));

    if (!rel.rls) {
      await apply(`ALTER TABLE ${rel.qualified} ENABLE ROW LEVEL SECURITY`);
      notes.push("switches Row Level Security on");
      await refresh();
    }

    let results = await probe();
    const open = findLeaks(cat, pop, intents, results, state.judging).findings.filter((f) => f.table === table && (["leak", "tamper", "forge"].includes(f.kind) || (f.kind === "join" && kinds.has("join"))));
    const bad = results.filter((x) => open.some((f) => f.probes.includes(x.id)));
    if (bad.length) {
      let permissive = rel.policies.filter((p) => p.permissive);
      for (const p of [...permissive]) {
        const reach = bad.filter((x) => covers(p, x.op) && appliesTo(p, x.actor));
        if (!reach.length) continue;
        const guilty = await attempt(sb, async () => {
          for (const other of permissive) if (other.name !== p.name) await sb.exec(`DROP POLICY ${quoteIdent(other.name)} ON ${rel.qualified}`);
          // Changing a row through the API needs to find it first.
          if (reach.some((x) => x.op !== "read" && x.op !== "add")) await sb.exec(`CREATE POLICY sp_visible ON ${rel.qualified} FOR SELECT USING (true)`);
          const alone = await runProbes(sb, cat, reach.filter((x) => x.op !== "read" || !reach.some((y) => y.op !== "read" && y.op !== "add")));
          return alone.some((x) => x.outcome === "allowed");
        });
        const readsToo = !guilty && reach.some((x) => x.op === "read") && reach.some((x) => x.op !== "read");
        const guiltyRead = readsToo
          ? await attempt(sb, async () => {
              for (const other of permissive) if (other.name !== p.name) await sb.exec(`DROP POLICY ${quoteIdent(other.name)} ON ${rel.qualified}`);
              return (await runProbes(sb, cat, reach.filter((x) => x.op === "read"))).some((x) => x.outcome === "allowed");
            })
          : false;
        if (!guilty && !guiltyRead) continue;
        if (misnamedServerRule(p)) {
          await apply(`ALTER POLICY ${quoteIdent(p.name)} ON ${rel.qualified} TO service_role`);
          notes.push(`limits "${p.name}" to the server`);
        } else {
          await apply(`DROP POLICY ${quoteIdent(p.name)} ON ${rel.qualified}`);
          permissive = permissive.filter((x) => x.name !== p.name);
          notes.push(`removes "${p.name}"`);
        }
      }
      await refresh();
      results = await probe();
    }

    // Give back what the app legitimately uses.
    const invite = cat.memberTables.includes(table) ? inviteCondition(rel, cat) : null;
    const lost = () => results.filter((x) => legit.has(x.id) && x.outcome !== "allowed" && x.actor !== "server");
    const taken = new Set(rel.policies.map((p) => p.name));
    const create = async (sql: string) => {
      const name = /^CREATE POLICY ("(?:[^"]|"")+"|\w+)/.exec(sql)![1].replace(/^"|"$/g, "").replace(/""/g, '"');
      if (taken.has(name)) await apply(`DROP POLICY ${quoteIdent(name)} ON ${rel.qualified}`);
      taken.add(name);
      await apply(sql);
    };
    if (kinds.has("join") && invite) {
      for (const h of invite.helpers) await apply(h);
      await create(`CREATE POLICY ${quoteIdent(`Members can add people to their ${human(table).replace(/ (?:members?|users?)$/, "")}`.slice(0, 63))} ON ${rel.qualified} FOR INSERT TO authenticated WITH CHECK (${invite.sql})`);
      notes.push("lets only members and the founder of a team add people to it");
      await refresh();
      results = await probe();
    }
    const missing = lost();
    if (missing.length) {
      const open = (x: ProbeResult) => x.actor === "visitor" || x.actor === "stranger" || !rel.owner;
      const publicRead = missing.filter((x) => open(x) && x.op === "read" && x.state === "default");
      if (publicRead.length) {
        const everyone = publicRead.some((x) => x.actor === "visitor");
        await create(`CREATE POLICY ${quoteIdent(`${everyone ? "Everyone" : "Signed-in users"} can read ${human(table)}`.slice(0, 63))} ON ${rel.qualified} FOR SELECT TO ${everyone ? "anon, authenticated" : "authenticated"} USING (true)`);
      }
      const publish = pop.publishing.get(table);
      if (publish && missing.some((x) => x.state === "published" && open(x))) {
        const cond = Object.entries(publish)
          .map(([k, v]) => (rel.columns.find((c) => c.name === k)?.category === "D" ? `${quoteIdent(k)} IS NOT NULL` : `${quoteIdent(k)} = ${literal(v)}`))
          .join(" AND ");
        await create(`CREATE POLICY ${quoteIdent(`Everyone can read published ${human(table)}`.slice(0, 63))} ON ${rel.qualified} FOR SELECT TO anon, authenticated USING (${cond})`);
      }
      if (missing.some((x) => x.op === "add" && open(x))) await create(`CREATE POLICY ${quoteIdent(`Everyone can send ${human(table)}`.slice(0, 63))} ON ${rel.qualified} FOR INSERT TO anon, authenticated WITH CHECK (true)`);
      // Only what the developer left open on purpose gets here.
      for (const op of ["change", "delete"] as const) {
        const by = missing.filter((x) => x.op === op && (x.actor === "visitor" || x.actor === "stranger"));
        if (!by.length) continue;
        const everyone = by.some((x) => x.actor === "visitor");
        await create(`CREATE POLICY ${quoteIdent(`${everyone ? "Everyone" : "Signed-in users"} can ${op} ${human(table)}`.slice(0, 63))} ON ${rel.qualified} FOR ${op === "change" ? "UPDATE" : "DELETE"} TO ${everyone ? "anon, authenticated" : "authenticated"} USING (true)${op === "change" ? " WITH CHECK (true)" : ""}`);
      }
      if (rel.owner) {
        const ops = new Set(missing.filter((x) => x.actor === "owner" || x.actor === "teammate").map((x) => x.op));
        const { sql, helpers } = ownerCondition(rel, rel.owner, cat);
        if (ops.size) for (const h of helpers) await apply(h);
        for (const op of ["read", "add", "change", "delete"] as const) {
          if (!ops.has(op)) continue;
          // "The row carries my name" would let anybody walk into any team.
          if (op === "add" && invite) for (const h of invite.helpers) await apply(h);
          await create(ownerPolicy(rel, op, op === "add" && invite ? invite.sql : sql, rel.owner.kind === "member"));
        }
        if (ops.size) notes.push(`lets ${rel.owner.kind === "member" ? "team members" : "owners"} keep reaching ${rel.owner.kind === "member" ? "their team's" : "their own"} rows`);
      }
    }

    if (kinds.has("self_promotion")) {
      const raised = new Set(findings.filter((f) => f.kind === "self_promotion").flatMap((f) => f.columns));
      const power = powerColumns(rel).filter((c) => /role|admin/i.test(c));
      const keep = rel.grants.authenticated.update.filter((c) => !raised.has(c) && !power.includes(c));
      await apply(`REVOKE UPDATE ON ${rel.qualified} FROM anon, authenticated`);
      if (keep.length) await apply(`GRANT UPDATE (${keep.map(quoteIdent).join(", ")}) ON ${rel.qualified} TO authenticated`);
      notes.push(`stops people from editing ${[...raised].join(", ")} on their own row`);
    }
    if (kinds.has("column_leak")) {
      const hidden = new Set(privateColumns(rel, intent.sensitive));
      const visible = rel.columns.filter((c) => !hidden.has(c.name)).map((c) => quoteIdent(c.name));
      await apply(`REVOKE SELECT ON ${rel.qualified} FROM anon, authenticated`);
      await apply(`GRANT SELECT (${visible.join(", ")}) ON ${rel.qualified} TO anon, authenticated`);
      if (rel.owner?.kind === "direct") {
        const fn = `public.${quoteIdent(`my_${table}`)}`;
        const { sql } = ownerCondition(rel, rel.owner, cat, "t");
        await apply(`CREATE OR REPLACE FUNCTION ${fn}() RETURNS SETOF ${rel.qualified} LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$ SELECT t.* FROM ${rel.qualified} t WHERE ${sql} $$`);
        await apply(`REVOKE ALL ON FUNCTION ${fn}() FROM PUBLIC, anon`);
        await apply(`GRANT EXECUTE ON FUNCTION ${fn}() TO authenticated`);
      }
      notes.push(`hides ${[...hidden].join(", ")} from everybody but the owner`);
    }
  });

  if (!statements.length) return null;
  const summary = notes.length ? `This ${notes.length > 1 ? `${notes.slice(0, -1).join(", ")} and ${notes[notes.length - 1]}` : notes[0]}.` : "Tightens the rules of this table.";
  return { table, statements, summary, author: "rules", model: "rule-engine" };
}

/**
 * The repair of one function. Its code is never rewritten: either it works with the caller's own
 * rights from now on, so that the rules on the tables decide, or fewer people may call it. The
 * first way that shuts the door and keeps what people rightly use is the fix. `others` are the
 * fixes of the tables, which the function has to live with.
 */
export async function repairFunction(state: AccessState, label: string, others: TableFix[]): Promise<TableFix | null> {
  const { sb, pop, intents, calls, legitCalls } = state;
  const fn = state.cat.functions.find((f) => f.label === label);
  const findings = state.findings.filter((f) => f.table === label && f.sure);
  if (!fn || !findings.length) return null;
  const needed = calls.filter((c) => c.fn === label && legitCalls.has(c.id) && c.actor !== "server");
  const own = calls.filter((c) => c.fn === label && c.actor === "owner" && worked(c));
  const revoke = (from: string, to: string) => [`REVOKE EXECUTE ON FUNCTION ${fn.signature} FROM ${from}`, `GRANT EXECUTE ON FUNCTION ${fn.signature} TO ${to}`];
  const follow = { statements: [`ALTER FUNCTION ${fn.signature} SECURITY INVOKER`], summary: "This makes the function follow the rules of the tables behind it, like any other request." };
  const members = { statements: revoke("PUBLIC, anon", "authenticated, service_role"), summary: "This lets only people with an account call the function." };
  const server = { statements: revoke("PUBLIC, anon, authenticated", "service_role"), summary: "This lets only the server call the function." };
  const ways = needed.length ? (findings.every((f) => f.actors.every((a) => a === "visitor")) ? [members, follow] : [follow]) : findings.every((f) => f.kind === "function_leak") ? [follow, server] : [server];

  return trial(sb, async () => {
    for (const s of others.flatMap((f) => f.statements)) await sb.exec(s);
    for (const way of ways) {
      const holds = await attempt(sb, async () => {
        for (const s of way.statements) await sb.exec(s);
        const cat = await readCatalog(sb);
        const again = await runCalls(sb, cat, pop, buildCalls(cat, pop, calls).filter((c) => c.fn === label));
        const now = new Map(again.map((c) => [c.id, c]));
        if (needed.some((c) => !worked(now.get(c.id)))) return false;
        // Following the rules is only worth it when Alice still gets her own rows that way.
        if (way === follow && !own.some((c) => worked(now.get(c.id)))) return false;
        return !findFunctionLeaks(cat, pop, intents, again, state.judging).findings.some((f) => findings.some((x) => x.id === f.id));
      }).catch(() => false);
      if (holds) return { table: label, ...way, author: "rules" as const, model: "rule-engine" };
    }
    return null;
  });
}

/** What the developer has to change in the app itself, when a fix cannot hide it. */
export function appChanges(fixes: TableFix[], findings: Finding[] = []): string[] {
  const out: string[] = [];
  const left = [...new Set(findings.filter((f) => f.sure && f.kind.startsWith("function_") && !fixes.some((x) => x.table === f.table)).map((f) => f.table))];
  if (left.length) out.push(`${left.join(", ")}: no permission can tell the right people from the wrong ones here. Compare the row's owner with auth.uid() in the code of the function, and refuse when auth.uid() is null.`);
  for (const f of fixes) {
    if (f.statements.some((s) => /^REVOKE EXECUTE ON FUNCTION .* FROM PUBLIC, anon, authenticated$/.test(s)) && findings.some((x) => x.table === f.table)) out.push(`Only your server can call ${f.table} now. If the app calls it from the browser, move that call into an Edge Function or an API route.`);
    if (findings.some((x) => x.table === f.table && x.kind === "join" && x.sure)) out.push(`People can no longer add themselves to ${f.table}. If your app accepts invitations that way, let a member or your server add the new person.`);
    const raised = findings.find((x) => x.table === f.table && x.kind === "self_promotion" && x.sure && x.actors.includes("teammate"));
    if (raised) out.push(`Nobody can change ${raised.columns.join(", ")} on ${f.table} through the API any more, the people who run the team included. Let your server do it.`);
    if (f.statements.some((s) => /^GRANT SELECT \(/.test(s))) {
      const own = f.statements.some((s) => s.includes(`"my_${f.table}"`) || s.includes(`my_${f.table}()`));
      out.push(`Replace select('*') on ${f.table} with the columns you show${own ? `, and load a person's own private fields with rpc('my_${f.table}')` : ""}.`);
    }
  }
  return out;
}

const SAFE_KINDS = new Set(["CreatePolicyStmt", "AlterPolicyStmt", "DropStmt", "AlterTableStmt", "GrantStmt", "CreateFunctionStmt", "CreateSchemaStmt", "ViewStmt", "AlterFunctionStmt"]);

/**
 * A fix may only touch access: no data, no columns, no tables. Returns why a statement is
 * refused, or null.
 */
export async function refuseStatement(sql: string, tables: ReadonlySet<string>): Promise<string | null> {
  let parsed;
  try {
    parsed = await splitStatements(sql);
  } catch (e) {
    return `not valid SQL: ${(e as Error).message}`;
  }
  if (parsed.length !== 1) return "must be exactly one statement";
  const { kind, node } = parsed[0];
  if (!SAFE_KINDS.has(kind) || kind === "ViewStmt") return `${kind} is not an access statement`;
  const target = (rv: { schemaname?: string; relname?: string } | undefined) => {
    if (!rv?.relname) return "names no table";
    if (rv.schemaname && rv.schemaname !== "public") return `touches schema ${rv.schemaname}`;
    return tables.has(rv.relname) ? null : `touches ${rv.relname}, which has no finding`;
  };
  if (kind === "AlterFunctionStmt") {
    const name = (node.func?.objname ?? []).map((x: { String?: { sval?: string } }) => x.String?.sval).at(-1) as string | undefined;
    if (!name || ![...tables].some((t) => t.startsWith(`${name}(`))) return `touches the function ${name ?? "?"}, which has no finding`;
    const only = (node.actions ?? []).every((a: { DefElem?: { defname?: string; arg?: { Boolean?: { boolval?: boolean } } } }) => a.DefElem?.defname === "security" && !a.DefElem.arg?.Boolean?.boolval);
    return only ? null : "may only make a function run with the caller's rights";
  }
  if (kind === "CreatePolicyStmt" || kind === "AlterPolicyStmt") return target(node.table);
  if (kind === "DropStmt") {
    if (node.removeType !== "OBJECT_POLICY") return "may only drop policies";
    const names = (node.objects?.[0]?.List?.items ?? []).map((x: { String?: { sval?: string } }) => x.String?.sval).filter(Boolean) as string[];
    const table = names[names.length - 2];
    return table && tables.has(table) ? null : `touches ${table ?? "an unknown table"}, which has no finding`;
  }
  if (kind === "AlterTableStmt") {
    const ok = (node.cmds ?? []).every((c: { AlterTableCmd?: { subtype?: string; def?: { List?: { items?: { DefElem?: { defname?: string } }[] } } } }) => {
      const cmd = c.AlterTableCmd;
      if (cmd?.subtype === "AT_EnableRowSecurity" || cmd?.subtype === "AT_ForceRowSecurity") return true;
      return cmd?.subtype === "AT_SetRelOptions" && (cmd.def?.List?.items ?? []).every((i) => i.DefElem?.defname === "security_invoker");
    });
    return ok ? target(node.relation) : "may only switch Row Level Security or security_invoker on";
  }
  if (kind === "GrantStmt") {
    const grantees = (node.grantees ?? []).map((g: { RoleSpec?: { rolename?: string; roletype?: string } }) => g.RoleSpec?.rolename ?? "PUBLIC") as string[];
    if (node.is_grant && grantees.includes("PUBLIC")) return "may not grant to PUBLIC";
    if (node.objtype === "OBJECT_TABLE") {
      for (const o of node.objects ?? []) {
        const why = target(o.RangeVar);
        if (why) return why;
      }
    } else if (node.is_grant && !["OBJECT_FUNCTION", "OBJECT_SCHEMA"].includes(node.objtype)) return `may not grant on ${node.objtype}`;
    return null;
  }
  if (kind === "CreateFunctionStmt") {
    const opts = JSON.stringify(node.options ?? []);
    if (/"defname":"security"/.test(opts) && !/search_path/.test(opts)) return "a SECURITY DEFINER function has to pin its search_path";
    return null;
  }
  return null;
}

export type { Probe };
