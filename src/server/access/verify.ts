import { quoteIdent } from "../sql/quote";
import { readCatalog } from "./catalog";
import { findLeaks } from "./findings";
import { buildCalls, findFunctionLeaks, runCalls, worked, type CallResult } from "./functions";
import { expected } from "./intent";
import { buildProbes, runProbes } from "./probes";
import { attempt, refuseStatement, trial, type AccessState } from "./repair";
import type { AccessCatalog, Finding, FunctionInfo, GateResult, PolicyInfo, ProbeResult, Relation, TableFix } from "./types";

/**
 * The three gates. None of them asks a model: the fix is applied to the rebuilt project and
 * the same people knock on the same doors again.
 */

export interface Failure {
  table: string | null;
  text: string;
}

export interface Verification {
  passed: boolean;
  gates: GateResult[];
  /** Per gate, so a retry can be told what went wrong with its table. */
  failures: Failure[];
  after: { results: ProbeResult[]; calls: CallResult[]; findings: Finding[] } | null;
  rollback: string[];
}

const ACTOR = { visitor: "a visitor", stranger: "a stranger", teammate: "a teammate", owner: "the owner", server: "the server" } as const;
const VERB = { read: "read", change: "change", delete: "delete", add: "add to" } as const;

const samePolicy = (a: PolicyInfo, b: PolicyInfo) =>
  a.command === b.command && a.permissive === b.permissive && a.using === b.using && a.check === b.check && [...a.roles].sort().join() === [...b.roles].sort().join();

function createPolicy(r: Relation, p: PolicyInfo): string {
  const roles = p.roles.map((x) => (x === "public" ? "PUBLIC" : quoteIdent(x))).join(", ");
  return `CREATE POLICY ${quoteIdent(p.name)} ON ${r.qualified} AS ${p.permissive ? "PERMISSIVE" : "RESTRICTIVE"} FOR ${p.command} TO ${roles}${p.using ? ` USING (${p.using})` : ""}${p.check ? ` WITH CHECK (${p.check})` : ""}`;
}

const sameCallers = (a: FunctionInfo, b: FunctionInfo) => a.acl.join() === b.acl.join();

/** SQL that puts every rule and grant back exactly as it was. */
export function rollbackStatements(before: AccessCatalog, after: AccessCatalog, fixes: TableFix[]): string[] {
  const out: string[] = [];
  for (const b of before.relations) {
    const a = after.relations.find((x) => x.name === b.name);
    if (!a) continue;
    for (const p of a.policies) {
      const old = b.policies.find((x) => x.name === p.name);
      if (!old || !samePolicy(old, p)) out.push(`DROP POLICY ${quoteIdent(p.name)} ON ${b.qualified}`);
    }
    for (const p of b.policies) {
      const now = a.policies.find((x) => x.name === p.name);
      if (!now || !samePolicy(now, p)) out.push(createPolicy(b, p));
    }
    if (a.rls && !b.rls && b.kind === "table") out.push(`ALTER TABLE ${b.qualified} DISABLE ROW LEVEL SECURITY`);
    if (b.kind === "view" && a.securityInvoker !== b.securityInvoker) out.push(`ALTER VIEW ${b.qualified} RESET (security_invoker)`);
    if (JSON.stringify(a.acl) !== JSON.stringify(b.acl)) {
      out.push(`REVOKE ALL ON ${b.qualified} FROM PUBLIC, anon, authenticated, service_role`);
      const grouped = new Map<string, string[]>();
      for (const g of b.acl) {
        const key = `${g.role}|${g.column ?? ""}`;
        grouped.set(key, [...(grouped.get(key) ?? []), g.privilege]);
      }
      for (const [key, privileges] of grouped) {
        const [role, column] = key.split("|");
        const list = privileges.map((p) => (column ? `${p} (${quoteIdent(column)})` : p)).join(", ");
        out.push(`GRANT ${list} ON ${b.qualified} TO ${role === "public" ? "PUBLIC" : quoteIdent(role)}`);
      }
    }
  }
  for (const b of before.functions) {
    const a = after.functions.find((x) => x.signature === b.signature);
    if (!a) continue;
    if (a.definer !== b.definer) out.push(`ALTER FUNCTION ${b.signature} SECURITY ${b.definer ? "DEFINER" : "INVOKER"}`);
    if (sameCallers(a, b)) continue;
    out.push(`REVOKE ALL ON FUNCTION ${b.signature} FROM PUBLIC, anon, authenticated, service_role`);
    if (b.acl.length) out.push(`GRANT EXECUTE ON FUNCTION ${b.signature} TO ${b.acl.map((x) => (x === "public" ? "PUBLIC" : quoteIdent(x))).join(", ")}`);
  }
  const functions = fixes.flatMap((f) => f.statements.map((s) => /^\s*CREATE (?:OR REPLACE )?FUNCTION ([^(]+)\(\s*\)/i.exec(s)?.[1]).filter((x): x is string => Boolean(x)));
  for (const fn of new Set(functions)) out.push(`DROP FUNCTION IF EXISTS ${fn}()`);
  return out;
}

/** Rules, grants and switches of every table and function: equal strings mean equal access. */
const fingerprint = (cat: AccessCatalog) =>
  JSON.stringify([
    cat.functions.map((f) => [f.signature, f.definer, f.acl]),
    cat.relations.map((r) => [
      r.name,
      r.rls,
      r.securityInvoker ?? null,
      r.policies.map((p) => [p.name, p.command, p.permissive, p.using, p.check, [...p.roles].sort()]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
      r.acl.map((a) => `${a.role}|${a.privilege}|${a.column ?? ""}`).sort(),
    ]),
  ]);

/** One list to run: helpers shared by several tables appear once. */
export function mergeStatements(fixes: TableFix[]): { table: string; sql: string }[] {
  const seen = new Set<string>();
  const out: { table: string; sql: string }[] = [];
  for (const f of fixes) {
    for (const s of f.statements) {
      const sql = s.trim().replace(/;\s*$/, "");
      if (seen.has(sql)) continue;
      seen.add(sql);
      out.push({ table: f.table, sql });
    }
  }
  return out;
}

export async function verifyFixes(state: AccessState, fixes: TableFix[]): Promise<Verification> {
  const { sb, cat, pop, intents, results, judging, legit, calls, legitCalls } = state;
  const targets = state.findings.filter((f) => f.sure && fixes.some((x) => x.table === f.table));
  const tables = new Set(fixes.map((f) => f.table));
  const statements = mergeStatements(fixes);
  const failures: Failure[] = [];
  const gate = (id: GateResult["gate"], checked: number, ok: string, mine: Failure[]): GateResult => ({ gate: id, passed: mine.length === 0, checked, reason: mine.length ? mine[0].text : ok, failures: mine.map((f) => f.text) });

  const refused: Failure[] = [];
  for (const s of statements) {
    const why = await refuseStatement(s.sql, tables);
    if (why) refused.push({ table: s.table, text: `${s.table}: ${why} (${s.sql.slice(0, 80)})` });
  }
  if (refused.length) {
    return { passed: false, gates: [gate("safe_to_ship", statements.length, "", refused)], failures: refused, after: null, rollback: [] };
  }

  const apply = async (list: { table: string; sql: string }[]): Promise<Failure | null> => {
    for (const s of list) {
      try {
        await sb.exec(s.sql);
      } catch (e) {
        return { table: s.table, text: `${s.table}: PostgreSQL refused the fix: ${(e as Error).message} (${s.sql.slice(0, 120)})` };
      }
    }
    return null;
  };

  return trial(sb, async () => {
    await sb.exec("SAVEPOINT sp_apply");
    const first = await apply(statements);
    if (first) {
      // Try every table on its own, so that one retry can repair all of them instead of the first.
      await sb.exec("ROLLBACK TO SAVEPOINT sp_apply");
      const each: Failure[] = [];
      for (const f of fixes) {
        const why = await attempt(sb, () => apply(f.statements.map((sql) => ({ table: f.table, sql }))));
        if (why) each.push(why);
      }
      const all = each.length ? each : [first];
      return { passed: false, gates: [gate("safe_to_ship", statements.length, "", all)], failures: all, after: null, rollback: [] };
    }
    const fixedCat = await readCatalog(sb);
    const after = await runProbes(sb, fixedCat, buildProbes(fixedCat, pop));
    // The same calls as before, and those that a function added by the fix makes possible.
    const again = buildCalls(cat, pop, calls);
    const known = new Set(again.map((c) => c.id));
    const callsAfter = await runCalls(sb, fixedCat, pop, [...again, ...buildCalls(fixedCat, pop).filter((c) => !known.has(c.id) && !cat.functions.some((f) => f.label === c.fn))]);
    const left = [...findLeaks(fixedCat, pop, intents, after, judging).findings, ...findFunctionLeaks(fixedCat, pop, intents, callsAfter, judging).findings];

    // Gate 1: the same break-ins fail now.
    const closed: Failure[] = targets
      .filter((t) => left.some((f) => f.id === t.id && f.sure))
      .map((t) => ({ table: t.table, text: `Still open: ${left.find((f) => f.id === t.id)!.title} ${left.find((f) => f.id === t.id)!.cause}` }));

    // Gate 2: everything the app does legitimately still works.
    const now = new Map(after.map((x) => [x.id, x]));
    const works: Failure[] = [];
    let kept = 0;
    for (const x of results) {
      if (!legit.has(x.id)) continue;
      kept++;
      const y = now.get(x.id);
      if (y?.outcome === "allowed") continue;
      const blame = tables.has(x.table) ? x.table : null;
      works.push({ table: blame, text: `${ACTOR[x.actor][0].toUpperCase()}${ACTOR[x.actor].slice(1)} can no longer ${VERB[x.op]} ${x.table}${x.state === "published" ? " after it is published" : ""}${y?.error ? ` (${y.error})` : ""}.` });
    }

    const answered = new Map(callsAfter.map((c) => [c.id, c]));
    for (const c of calls) {
      if (!legitCalls.has(c.id)) continue;
      kept++;
      const y = answered.get(c.id);
      if (!worked(y)) works.push({ table: tables.has(c.fn) ? c.fn : null, text: `${ACTOR[c.actor][0].toUpperCase()}${ACTOR[c.actor].slice(1)} can no longer use ${c.fn}${y?.error ? ` (${y.error})` : ""}.` });
    }

    // Gate 3: only access statements, nothing newly opened, and a way back.
    const safe: Failure[] = [];
    for (const f of left) {
      if (!f.sure || !f.kind.startsWith("function_") || state.findings.some((x) => x.id === f.id)) continue;
      safe.push({ table: tables.has(f.table) ? f.table : null, text: `The fix opens a new door: ${f.title}` });
    }
    const was = new Map(results.map((x) => [x.id, x]));
    for (const y of after) {
      if (y.outcome !== "allowed" || (y.actor !== "visitor" && y.actor !== "stranger")) continue;
      const x = was.get(y.id);
      if (!x || x.outcome === "allowed" || fixedCat.relations.find((r) => r.name === y.table)?.kind === "view") continue;
      const intent = intents.find((i) => i.table === y.table);
      if (intent && expected(intent, y.actor, y.op, y.state)) continue;
      safe.push({ table: tables.has(y.table) ? y.table : null, text: `The fix opens a new door: ${ACTOR[y.actor]} can now ${VERB[y.op]} ${y.table}.` });
    }
    const rollback = rollbackStatements(cat, fixedCat, fixes);
    try {
      for (const s of rollback) await sb.exec(s);
      if (fingerprint(await readCatalog(sb)) !== fingerprint(cat)) safe.push({ table: null, text: "The rollback does not restore the original rules exactly." });
    } catch (e) {
      safe.push({ table: null, text: `The rollback fails: ${(e as Error).message}` });
    }

    failures.push(...closed, ...works, ...safe);
    const attempts = targets.reduce((n, t) => n + t.probes.length, 0);
    return {
      passed: failures.length === 0,
      gates: [
        gate("closed", attempts, `All ${attempts} break-ins that worked before are refused now.`, closed),
        gate("still_works", kept, `All ${kept} things the app does for the right people still work.`, works),
        gate("safe_to_ship", statements.length, `${statements.length} statements, access rules only, nothing newly opened, and the rollback restores the original rules.`, safe),
      ],
      failures,
      after: { results: after, calls: callsAfter, findings: left },
      rollback,
    };
  });
}
