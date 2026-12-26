import { introspect, type ColumnInfo } from "./introspect";
import type { Sandbox } from "../sandbox/client";
import { quoteIdent } from "../sql/quote";
import type { AccessCatalog, FunctionInfo, OwnerPath, PolicyInfo, Relation } from "./types";

/** Column names that hold the person a row belongs to, most telling first. */
const OWNER_NAMES = [
  /^(?:user_?id|owner_?id|owner|user|user_uuid|uid|auth_user_id|auth_id)$/i,
  /^(?:author_?id|author|creator_?id|created_by|profile_?id|account_owner|customer_?id|client_?id|student_?id|patient_?id|member_?id|host_?id|seller_?id|buyer_?id|sender_?id|from_user_?id|requester_?id|employee_?id|driver_?id)$/i,
  /(?:^|_)(?:user|owner|author|creator|profile|customer|student|patient|sender|buyer|seller)_?(?:id|uuid)$/i,
];
/** People who merely touched the row, or received it. */
const BYSTANDER = /(?:assigned|approved|reviewed|updated|modified|deleted|invited|verified|resolved|processed|receiver|recipient|to_user|target)|(?<!created|owned|posted|uploaded|submitted|written|requested|ordered|booked)_by(?:_id)?$/i;
const MEMBER_TABLE = /(?:member|participant|collaborator|membership|enrol|_users$|^users_|user_(?:roles?|teams?|orgs?|organi[sz]ations?|workspaces?|groups?|compan)|(?:team|org|organi[sz]ation|workspace|group|company|clinic|store|project)_(?:users?|staff|access|roles?))/i;

const POWER_TABLE = /(?:^|_)(?:admins?(?:_emails?)?|administrators?|staffs?|moderators?|super_?(?:users?|admins?)|platform_(?:users?|admins?)|operators?|employees?|back_?office)(?:_(?:users?|profiles?|members?|accounts?|roles?|permissions?))?$|^(?:app_|site_|platform_)?owners$/i;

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

const fks = (t: Relation) =>
  t.constraints
    .filter((k) => k.type === "f" && k.columns.length === 1 && k.refTable && k.refColumns?.length === 1)
    .map((k) => ({ column: k.columns[0], table: k.refTable!, refColumn: k.refColumns![0] }));

/** The team a membership row belongs to: its column, and the table that column points at. */
export function teamOf(member: Relation, cat: AccessCatalog): { column: string; team: Relation; teamColumn: string } | null {
  for (const f of fks(member)) {
    const team = cat.relations.find((r) => r.kind === "table" && r.name === unquote(f.table));
    if (team && team !== member && !member.userColumns.includes(f.column)) return { column: f.column, team, teamColumn: f.refColumn };
  }
  return null;
}

/**
 * Does one of the project's own functions or rules decide by this column of this table? Either it
 * compares the column with something, or it looks up nothing else about the caller.
 */
export function decidesBy(cat: AccessCatalog, table: string, column: string): boolean {
  const name = column.replace(/[$]/g, "\\$&");
  const reads = new RegExp(`(?<!\\w)${table.replace(/[$]/g, "\\$&")}(?!\\w)`, "i");
  const compares = new RegExp(`\\w*${name}\\w*"?\\)*(?:::\\w+)?\\s*(?:=|<>|!=|(?:not\\s+)?in\\s*\\()\\s*(?:any\\s*)?[('A]`, "i");
  const looksUp = new RegExp(`select\\s+(?:\\w+\\.)?"?${name}"?(?:::\\w+)?\\s+(?:into\\s+\\w+\\s+)?from`, "i");
  // auth.role() is the caller's API role, not a column.
  return cat.logic.map((body) => body.replace(/auth\.role\(\)/gi, "")).some((body) => reads.test(body) && (compares.test(body) || looksUp.test(body)));
}

function findOwners(relations: Relation[]): string[] {
  const tables = relations.filter((r) => r.kind === "table");
  const byName = new Map(tables.map((t) => [t.name, t]));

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
    // The rules know best: in `reporter_id = auth.uid()` the other user column is whom it is about.
    const signs = (name: string) => rules.get(t.name)!.has(name) || /auth\.uid\(\)/i.test(t.columns.find((c) => c.name === name)?.defaultExpr ?? "");
    const best = [...users].filter((c) => ownerRank(c) < 10).sort((a, b) => Number(signs(b)) - Number(signs(a)) || ownerRank(a) - ownerRank(b))[0];
    if (best) t.owner = { kind: "direct", column: best };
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
  const [tables, rels, pols, privs] = await Promise.all([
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
  const bodies = await sb.query<{ name: string; src: string }>(
    `SELECT p.proname::text AS name, coalesce(nullif(p.prosrc, ''), pg_get_functiondef(p.oid), '') AS src FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'auth', 'storage', 'extensions', 'realtime', 'vault', 'cron', 'net', 'supabase_functions', 'sp_probe')`
  );
  const consults = (expr: string, depth = 2): string => {
    const called = new Set([...expr.matchAll(/([a-z_][\w$]*)\s*\(/gi)].map((m) => m[1].toLowerCase()));
    const own = bodies.rows.filter((b) => called.has(b.name.toLowerCase())).map((b) => b.src.replace(/--[^\n]*/g, ""));
    return [...own, ...(depth > 1 ? own.map((src) => consults(src, depth - 1)) : [])].filter(Boolean).join("\n");
  };
  const triggers = await sb.query<{ table: string; type: number }>(
    `SELECT c.relname::text AS "table", t.tgtype::int AS type FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
      WHERE NOT t.tgisinternal AND c.relnamespace = 'public'::regnamespace AND (t.tgtype & 2) = 2`
  );
  const beforeTriggers = (table: string) => {
    const mask = triggers.rows.filter((t) => t.table === table).reduce((m, t) => m | t.type, 0);
    return ([["add", 4], ["delete", 8], ["change", 16]] as const).filter(([, bit]) => mask & bit).map(([op]) => op);
  };
  const viewColumns = await sb.query<{ table: string; name: string; type: string; base: string; category: string }>(
    `SELECT c.relname::text AS "table", a.attname::text AS name, format_type(a.atttypid, a.atttypmod) AS type, t.typname::text AS base, t.typcategory::text AS category
       FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 JOIN pg_type t ON t.oid = a.atttypid
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('v', 'm') ORDER BY 1, 2`
  );

  const relations: Relation[] = [];
  for (const r of rels.rows) {
    const table = tables.find((t) => t.name === r.name);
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
          .map((c) => ({ name: c.name, type: c.type, baseType: c.base, category: c.category, notNull: false, defaultExpr: null, identity: "", generated: "", maxLength: null })),
      constraints: table?.constraints ?? [],
      primaryKey: table?.constraints.find((k) => k.type === "p")?.columns ?? [],
      rls: r.rls,
      policies: pols.rows.filter((p) => p.table === r.name).map((p) => ({ name: p.name, command: p.command, roles: p.roles, permissive: p.permissive, using: p.using, check: p.check, consults: consults(`${p.using ?? ""} ${p.check ?? ""}`) || undefined })),
      grants: { anon: grant("anon"), authenticated: grant("authenticated") },
      securityInvoker: isView ? r.invoker : undefined,
      viewDef: r.def ?? undefined,
      acl: acl.rows.filter((a) => a.table === r.name).map(({ role, privilege, column }) => ({ role, privilege, column })),
      userColumns: [],
      uniqueColumns: table?.uniqueColumns ?? [],
      beforeTriggers: beforeTriggers(r.name),
    });
  }
  const memberTables = findOwners(relations);
  const logic = [...bodies.rows.map((b) => b.src), ...pols.rows.map((p) => `${p.table} ${p.using ?? ""} ${p.check ?? ""}`)];
  // A list of e-mail addresses that a rule looks the caller up in: the team keeps it, nobody signs up to it.
  const guestList = (r: Relation) =>
    !r.owner && r.columns.some((c) => /e_?mail/i.test(c.name)) && !/invit/i.test(r.name) && logic.some((body) => new RegExp(`\\bfrom\\s+(?:public\\.)?"?${r.name.replace(/[$]/g, "\\$&")}"?(?!\\w)`, "i").test(body) && /auth\.email\(\)|auth\.jwt\(\)[^,;]{0,20}'email'/i.test(body));
  const functions = await readFunctions(sb, (body) => consults(body, 3));
  const powerTables = relations.filter((r) => r.kind === "table" && !memberTables.includes(r.name) && (POWER_TABLE.test(r.name) || guestList(r))).map((r) => r.name);
  return { relations, functions, memberTables, powerTables, logic };
}

/** The functions of the public schema that can be called at all: no triggers, nothing an extension brought. */
async function readFunctions(sb: Sandbox, consults: (body: string) => string): Promise<FunctionInfo[]> {
  const { rows } = await sb.query<{ oid: number; name: string; args: string; returns: string; definer: boolean; volatile: boolean; body: string; defaults: number; names: string[]; anon: boolean; authenticated: boolean; service: boolean; acl: string[]; types: { type: string; base: string; category: string; labels: string[] | null }[] }>(
    `SELECT p.oid::int AS oid, p.proname::text AS name, pg_get_function_identity_arguments(p.oid) AS args, format_type(p.prorettype, NULL) AS returns,
            p.prosecdef AS definer, p.provolatile = 'v' AS volatile, coalesce(nullif(p.prosrc, ''), pg_get_functiondef(p.oid), '') AS body, p.pronargdefaults::int AS defaults,
            ARRAY(SELECT coalesce(p.proargnames[i], '') FROM generate_series(1, coalesce(array_length(p.proargmodes, 1), p.pronargs)) i WHERE coalesce(p.proargmodes[i], 'i') IN ('i', 'b', 'v') ORDER BY i) AS names,
            has_function_privilege('anon', p.oid, 'EXECUTE') AS anon, has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated, has_function_privilege('service_role', p.oid, 'EXECUTE') AS service,
            ARRAY(SELECT coalesce(r.rolname, 'public')::text FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x LEFT JOIN pg_roles r ON r.oid = x.grantee WHERE x.grantee <> p.proowner ORDER BY 1) AS acl,
            (SELECT coalesce(jsonb_agg(jsonb_build_object('type', format_type(t.oid, NULL), 'base', t.typname, 'category', t.typcategory, 'labels', CASE WHEN t.typtype = 'e' THEN (SELECT jsonb_agg(e.enumlabel ORDER BY e.enumsortorder) FROM pg_enum e WHERE e.enumtypid = t.oid) END) ORDER BY a.n), '[]')
               FROM unnest(p.proargtypes::oid[]) WITH ORDINALITY a(oid, n) JOIN pg_type t ON t.oid = a.oid) AS types
       FROM pg_proc p
      WHERE p.pronamespace = 'public'::regnamespace AND p.prokind = 'f' AND p.prorettype NOT IN ('trigger'::regtype, 'event_trigger'::regtype)
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
      ORDER BY p.proname, args`
  );
  const label = (f: (typeof rows)[number]) => {
    const same = rows.filter((x) => x.name === f.name);
    if (same.length < 2) return `${f.name}()`;
    const types = f.types.map((t) => t.type).join(", ");
    return types.length > 60 && same.filter((x) => x.types.length === f.types.length).length === 1 ? `${f.name}(${f.types.length} parameters)` : `${f.name}(${types})`;
  };
  return rows.map((f) => ({
    name: f.name,
    label: label(f),
    signature: `public.${quoteIdent(f.name)}(${f.types.map((t) => t.type).join(", ")})`,
    params: f.types.map((t, i) => ({ name: f.names[i] ?? "", type: t.type, base: t.base, category: t.category, hasDefault: i >= f.types.length - f.defaults, enumLabels: t.labels ?? undefined })),
    returns: f.returns,
    definer: f.definer,
    volatile: f.volatile,
    body: f.body,
    consults: consults(f.body),
    callers: { anon: f.anon, authenticated: f.authenticated, service_role: f.service },
    acl: f.acl,
  }));
}
