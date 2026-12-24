import { introspect, type ColumnInfo } from "../engine/introspect";
import type { Sandbox } from "../sandbox/client";
import { quoteIdent } from "../sql/ast";
import type { AccessCatalog, OwnerPath, PolicyInfo, Relation } from "./types";

/** Column names that hold the person a row belongs to, most telling first. */
const OWNER_NAMES = [
  /^(?:user_?id|owner_?id|owner|user|user_uuid|uid|auth_user_id|auth_id)$/i,
  /^(?:author_?id|author|creator_?id|created_by|profile_?id|account_owner|customer_?id|client_?id|student_?id|patient_?id|member_?id|host_?id|seller_?id|buyer_?id|sender_?id|from_user_?id|requester_?id|employee_?id|driver_?id)$/i,
  /(?:^|_)(?:user|owner|author|creator|profile|customer|student|patient|sender|buyer|seller)_?(?:id|uuid)$/i,
];
/** People who merely touched the row, or received it. */
const BYSTANDER = /(?:assigned|approved|reviewed|updated|modified|deleted|invited|verified|resolved|processed|receiver|recipient|to_user|target)|(?<!created|owned|posted|uploaded|submitted|written|requested|ordered|booked)_by(?:_id)?$/i;
const MEMBER_TABLE = /(?:member|participant|collaborator|membership|enrol|_users$|^users_|user_(?:roles?|teams?|orgs?|organi[sz]ations?|workspaces?|groups?|compan)|(?:team|org|organi[sz]ation|workspace|group|company|clinic|store|project)_(?:users?|staff|access|roles?))/i;

const POWER_TABLE = /(?:^|_)(?:admins?(?:_emails?)?|administrators?|staffs?|moderators?|super_?(?:users?|admins?)|platform_(?:users?|admins?)|operators?|employees?|back_?office)(?:_(?:users?|profiles?|members?|accounts?|roles?|permissions?))?$/i;

const unquote = (s: string) => s.replace(/^public\./, "").replace(/^"|"$/g, "").replace(/""/g, '"');

const ownerRank = (name: string) => {
  const i = OWNER_NAMES.findIndex((re) => re.test(name));
  return (i < 0 ? OWNER_NAMES.length : i) + (BYSTANDER.test(name) ? 10 : 0);
};

const holdsUserId = (c: ColumnInfo) => c.baseType === "uuid" || c.category === "S";

/** Columns compared with auth.uid() anywhere in the table's own rules. */
function columnsInRules(r: Relation): Set<string> {
  const out = new Set<string>();
  const uid = String.raw`\(?\s*(?:\(\s*SELECT\s+)?auth\.uid\(\)(?:\s+AS\s+\w+\s*\))?\s*\)?(?:::text)?`;
  const col = String.raw`\(?"?([A-Za-z_][\w$]*)"?\)?(?:::\w+)?`;
  for (const p of r.policies) {
    // Inside EXISTS (SELECT …) an unqualified name may belong to the other table.
    for (const expr of [p.using, p.check]) {
      if (!expr || /\bFROM\b/i.test(expr.replace(/\(\s*SELECT\s+auth\.uid\(\)[^)]*\)/gi, ""))) continue;
      for (const re of [new RegExp(`${uid}\\s*=\\s*${col}`, "gi"), new RegExp(`${col}\\s*=\\s*${uid}`, "gi")]) {
        for (const m of expr.matchAll(re)) if (r.columns.some((c) => c.name === m[1])) out.add(m[1]);
      }
    }
  }
  return out;
}

function findOwners(relations: Relation[]): string[] {
  const tables = relations.filter((r) => r.kind === "table");
  const byName = new Map(tables.map((t) => [t.name, t]));
  const fks = (t: Relation) =>
    t.constraints
      .filter((k) => k.type === "f" && k.columns.length === 1 && k.refTable && k.refColumns?.length === 1)
      .map((k) => ({ column: k.columns[0], table: k.refTable!, refColumn: k.refColumns![0] }));

  // Profile tables: their own key is the user's id.
  const profileKey = new Map<string, string>();
  const rules = new Map(tables.map((t) => [t.name, columnsInRules(t)]));
  for (const t of tables) {
    const pk = t.primaryKey.length === 1 ? t.primaryKey[0] : null;
    if (pk && (fks(t).some((f) => f.column === pk && f.table === "auth.users") || (rules.get(t.name)!.has(pk) && holdsUserId(t.columns.find((c) => c.name === pk)!)))) profileKey.set(t.name, pk);
  }
  // "users" or "profiles" without a foreign key still mirrors auth.users in most projects.
  for (const t of tables) {
    const pk = t.primaryKey.length === 1 ? t.columns.find((c) => c.name === t.primaryKey[0]) : undefined;
    if (!profileKey.has(t.name) && pk?.baseType === "uuid" && !fks(t).some((f) => f.table === "auth.users") && /^(?:users?|profiles?|user_profiles?)$/i.test(t.name)) profileKey.set(t.name, pk.name);
  }

  for (const t of tables) {
    const users = new Set<string>(rules.get(t.name));
    if (profileKey.has(t.name)) users.add(profileKey.get(t.name)!);
    for (const f of fks(t)) {
      if (f.table === "auth.users" && f.refColumn === "id") users.add(f.column);
      if (profileKey.get(unquote(f.table)) === f.refColumn && unquote(f.table) !== t.name) users.add(f.column);
    }
    const linked = new Set(fks(t).map((f) => f.column));
    for (const c of t.columns) if (!linked.has(c.name) && c.baseType === "uuid" && ownerRank(c.name) < 2) users.add(c.name);
    t.userColumns = [...users];
    const best = [...users].sort((a, b) => ownerRank(a) - ownerRank(b))[0];
    if (best && ownerRank(best) < 10) t.owner = { kind: "direct", column: best };
  }

  const memberTables = tables.filter((t) => {
    if (t.owner?.kind !== "direct" || profileKey.has(t.name)) return false;
    const others = fks(t).filter((f) => f.table !== "auth.users" && !profileKey.has(unquote(f.table)));
    return others.length > 0 && MEMBER_TABLE.test(t.name);
  });

  // Rows without a user column belong to whoever owns the row they point at.
  const viaMember = (t: Relation): OwnerPath | undefined => {
    for (const m of memberTables) {
      if (m === t || m.owner?.kind !== "direct") continue;
      for (const f of fks(m)) {
        if (f.table === "auth.users" || profileKey.has(unquote(f.table))) continue;
        const base = { memberTable: m.name, memberColumn: f.column, memberUser: m.owner.column };
        if (unquote(f.table) === t.name) return { kind: "member", column: f.refColumn, ...base };
        const same = fks(t).find((x) => x.table === f.table && x.refColumn === f.refColumn);
        if (same) return { kind: "member", column: same.column, ...base };
      }
    }
    return undefined;
  };
  for (const t of tables) if (!t.owner) t.owner = viaMember(t);
  for (let round = 0; round < 4; round++) {
    let changed = false;
    for (const t of tables) {
      if (t.owner) continue;
      for (const f of fks(t)) {
        const parent = byName.get(unquote(f.table));
        // Pointing at a catalogue row somebody created does not make the row theirs.
        if (!parent?.owner || parent === t) continue;
        t.owner = { kind: "via", column: f.column, parent: parent.name, parentColumn: f.refColumn, path: parent.owner };
        changed = true;
        break;
      }
    }
    if (!changed) break;
  }
  return memberTables.map((t) => t.name);
}

/** Tables and views the API can reach, with their rules, grants and owners. */
export async function readCatalog(sb: Sandbox): Promise<AccessCatalog> {
  const [cat, rels, pols, privs] = await Promise.all([
    introspect(sb),
    sb.query<{ name: string; kind: string; rls: boolean; invoker: boolean; def: string | null }>(
      `SELECT c.relname::text AS name, c.relkind::text AS kind, c.relrowsecurity AS rls,
              coalesce(array_to_string(c.reloptions, ',') ~* 'security_invoker=(true|on|1)', false) AS invoker,
              CASE WHEN c.relkind IN ('v', 'm') THEN pg_get_viewdef(c.oid) END AS def
         FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm') ORDER BY 1`
    ),
    sb.query<{ table: string; name: string; command: PolicyInfo["command"]; roles: string[]; permissive: boolean; using: string | null; check: string | null }>(
      `SELECT tablename::text AS "table", policyname::text AS name, cmd AS command, roles::text[] AS roles, permissive = 'PERMISSIVE' AS permissive, qual AS "using", with_check AS "check"
         FROM pg_policies WHERE schemaname = 'public' ORDER BY tablename, policyname`
    ),
    sb.query<{ table: string; role: "anon" | "authenticated"; column: string; s: boolean; i: boolean; u: boolean; d: boolean }>(
      `SELECT c.relname::text AS "table", r.role, a.attname::text AS "column",
              has_column_privilege(r.role, c.oid, a.attnum, 'SELECT') AS s, has_column_privilege(r.role, c.oid, a.attnum, 'INSERT') AS i,
              has_column_privilege(r.role, c.oid, a.attnum, 'UPDATE') AS u, has_table_privilege(r.role, c.oid, 'DELETE') AS d
         FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
        CROSS JOIN (VALUES ('anon'), ('authenticated')) r(role)
        WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm') ORDER BY 1, 2, a.attnum`
    ),
  ]);

  const acl = await sb.query<{ table: string; role: string; privilege: string; column: string | null }>(
    `SELECT c.relname::text AS "table", coalesce(r.rolname, 'public')::text AS role, x.privilege_type::text AS privilege, NULL::text AS "column"
       FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) x LEFT JOIN pg_roles r ON r.oid = x.grantee
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm') AND x.grantee <> c.relowner
     UNION ALL
     SELECT c.relname::text, coalesce(r.rolname, 'public')::text, x.privilege_type::text, a.attname::text
       FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid CROSS JOIN LATERAL aclexplode(a.attacl) x LEFT JOIN pg_roles r ON r.oid = x.grantee
      WHERE c.relnamespace = 'public'::regnamespace AND NOT a.attisdropped AND x.grantee <> c.relowner
      ORDER BY 1, 2, 3, 4`
  );
  const bodies = await sb.query<{ src: string }>(
    `SELECT coalesce(p.prosrc, '') AS src FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'auth', 'storage', 'extensions', 'realtime', 'vault', 'cron', 'net', 'supabase_functions', 'sp_probe')`
  );
  const triggers = await sb.query<{ table: string; type: number }>(
    `SELECT c.relname::text AS "table", t.tgtype::int AS type FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
      WHERE NOT t.tgisinternal AND c.relnamespace = 'public'::regnamespace AND (t.tgtype & 2) = 2`
  );
  const beforeTriggers = (table: string) => {
    const mask = triggers.rows.filter((t) => t.table === table).reduce((m, t) => m | t.type, 0);
    return ([["add", 4], ["delete", 8], ["change", 16]] as const).filter(([, bit]) => mask & bit).map(([op]) => op);
  };
  const viewColumns = await sb.query<{ table: string; num: number; name: string; type: string; base: string; category: string }>(
    `SELECT c.relname::text AS "table", a.attnum::int AS num, a.attname::text AS name, format_type(a.atttypid, a.atttypmod) AS type, t.typname::text AS base, t.typcategory::text AS category
       FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 JOIN pg_type t ON t.oid = a.atttypid
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('v', 'm') ORDER BY 1, 2`
  );

  const relations: Relation[] = [];
  for (const r of rels.rows) {
    const table = cat.tables.find((t) => t.schema === "public" && t.name === r.name);
    const isView = r.kind === "v" || r.kind === "m";
    if (!table && !isView) continue;
    const grant = (role: "anon" | "authenticated") => {
      const rows = privs.rows.filter((p) => p.table === r.name && p.role === role);
      return {
        select: rows.filter((p) => p.s).map((p) => p.column),
        insert: rows.filter((p) => p.i).map((p) => p.column),
        update: rows.filter((p) => p.u).map((p) => p.column),
        delete: rows.some((p) => p.d),
      };
    };
    relations.push({
      kind: isView ? "view" : "table",
      name: r.name,
      qualified: `public.${quoteIdent(r.name)}`,
      columns:
        table?.columns ??
        viewColumns.rows
          .filter((c) => c.table === r.name)
          .map((c) => ({ num: c.num, name: c.name, type: c.type, baseType: c.base, category: c.category, notNull: false, defaultExpr: null, identity: "", generated: "", maxLength: null, numericScale: null })),
      constraints: table?.constraints ?? [],
      primaryKey: table?.constraints.find((k) => k.type === "p")?.columns ?? [],
      rls: r.rls,
      policies: pols.rows.filter((p) => p.table === r.name).map((p) => ({ name: p.name, command: p.command, roles: p.roles, permissive: p.permissive, using: p.using, check: p.check })),
      grants: { anon: grant("anon"), authenticated: grant("authenticated") },
      securityInvoker: isView ? r.invoker : undefined,
      viewDef: r.def ?? undefined,
      acl: acl.rows.filter((a) => a.table === r.name).map(({ role, privilege, column }) => ({ role, privilege, column })),
      userColumns: [],
      uniqueColumns: [...new Set((table?.indexes ?? []).filter((i) => i.unique).flatMap((i) => i.columns))],
      beforeTriggers: beforeTriggers(r.name),
    });
  }
  const memberTables = findOwners(relations);
  const powerTables = relations.filter((r) => r.kind === "table" && !memberTables.includes(r.name) && POWER_TABLE.test(r.name)).map((r) => r.name);
  const logic = [...bodies.rows.map((b) => b.src), ...pols.rows.map((p) => `${p.using ?? ""} ${p.check ?? ""}`)].join("\n");
  return { relations, memberTables, powerTables, logic };
}
