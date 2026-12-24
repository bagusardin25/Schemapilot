import { appliesTo, covers, expected, misnamedServerRule, privateColumns, sensitivity } from "./intent";
import { PRIVILEGE_COLUMN } from "./probes";
import type { Population } from "./populate";
import { PEOPLE } from "./supabase-shim";
import type { AccessCatalog, Actor, BrokenRule, Finding, Op, ProbeResult, Relation, Severity, TableIntent } from "./types";

/** Turns "the database let Sam delete Alice's order" into findings a non-engineer can act on. */

const words = (table: string) => table.replace(/_/g, " ").trim();
const list = (items: string[]) => (items.length < 2 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`);
const VERB: Record<Op, string> = { read: "read", change: "change", delete: "delete", add: "add fake rows to" };
const WHO: Record<"visitor" | "stranger", string> = { visitor: "Anyone on the internet, without logging in,", stranger: "Any signed-up user" };

/** A view shows Alice's data when one of her identifiers comes back. */
function showsOwner(p: ProbeResult, pop: Population): Record<string, unknown> | undefined {
  const marks = new Set<string>([PEOPLE.owner.id, PEOPLE.owner.email]);
  for (const r of pop.rows) if (r.world === "owner" && r.state === "default") for (const v of Object.values(r.data)) if (typeof v === "string" && /^[0-9a-f]{8}-0000-4000-8000-a[0-9a-f]{11}$/.test(v)) marks.add(v);
  return p.sample?.find((row) => Object.values(row).some((v) => typeof v === "string" && marks.has(v)));
}

/** Tables a view reads, by name. */
const readsFrom = (view: Relation, cat: AccessCatalog) => cat.relations.filter((t) => t.kind === "table" && new RegExp(`\\b${t.name.replace(/[$]/g, "\\$&")}\\b`).test(view.viewDef ?? ""));

function cause(r: Relation, ops: Op[], actors: Actor[]): { text: string; policies: string[] } {
  if (!r.rls) return { text: "Row Level Security is switched off for this table, so the API hands it to everybody.", policies: [] };
  const rules = r.policies.filter((p) => p.permissive && ops.some((o) => covers(p, o)) && actors.some((a) => appliesTo(p, a)));
  const wrong = rules.find(misnamedServerRule);
  if (wrong) return { text: `The rule "${wrong.name}" sounds like it is only for the server, but it applies to every caller.`, policies: rules.map((p) => p.name) };
  const open = rules.filter((p) => /^\(*\s*true\s*\)*$/i.test(p.using ?? p.check ?? ""));
  if (open.length) return { text: `The rule ${list(open.map((p) => `"${p.name}"`))} is always true, so it lets everybody through.`, policies: open.map((p) => p.name) };
  return { text: rules.length ? `The rule ${list(rules.map((p) => `"${p.name}"`))} does not check whose row it is.` : "No rule stops it.", policies: rules.map((p) => p.name) };
}

const ORDER: Record<Severity, number> = { critical: 0, high: 1, medium: 2 };

/**
 * `uncertain` names tables whose access rules could not be rebuilt completely: what was seen
 * there may be the sandbox's doing, so it is never reported as certain.
 */
export function findLeaks(cat: AccessCatalog, pop: Population, intents: TableIntent[], results: ProbeResult[], uncertain: ReadonlySet<string> = new Set()): { findings: Finding[]; broken: BrokenRule[] } {
  const findings: Finding[] = [];
  const broken: BrokenRule[] = [];
  const intentOf = new Map(intents.map((i) => [i.table, i]));
  const push = (f: Omit<Finding, "id">) => {
    const sure = f.sure && !uncertain.has(f.table);
    findings.push({ ...f, sure, question: sure ? undefined : (f.question ?? "purpose"), id: `${f.table}:${f.kind}` });
  };

  for (const r of cat.relations) {
    const mine = results.filter((x) => x.table === r.name);

    if (r.kind === "view") {
      const bases = readsFrom(r, cat);
      const priv = bases.filter((b) => ["personal", "shared", "internal", "inbox"].includes(intentOf.get(b.name)?.class ?? ""));
      if (!priv.length) continue;
      const hits = mine.filter((x) => x.op === "read" && (x.actor === "visitor" || x.actor === "stranger") && x.outcome === "allowed" && showsOwner(x, pop));
      if (!hits.length) continue;
      const row = showsOwner(hits[0], pop);
      const cols = Object.keys(row ?? {}).filter((c) => sensitivity(c));
      const who = hits.some((h) => h.actor === "visitor") ? "visitor" : "stranger";
      push({
        table: r.name,
        severity: cols.length || who === "visitor" ? "critical" : "high",
        kind: "view_bypass",
        title: `${WHO[who]} can read other people's ${list(priv.map((b) => words(b.name)))} through the view ${r.name}.`,
        cause: "The view runs with its creator's rights, so the rules on the tables behind it are skipped.",
        probes: hits.map((h) => h.id),
        actors: hits.map((h) => h.actor),
        ops: ["read"],
        columns: cols,
        policies: [],
        evidence: row,
        // A view that shows names and totals is often the public window onto a private table.
        sure: cols.length > 0 && !/public|leader|ranking|stats|summary/i.test(r.name) && priv.some((b) => intentOf.get(b.name)?.sure),
      });
      continue;
    }

    const intent = intentOf.get(r.name);
    if (!intent) continue;
    for (const x of mine) {
      if (x.actor !== "owner" || x.outcome !== "broken" || x.op === "add" || !x.error || uncertain.has(r.name)) continue;
      const known = broken.find((b) => b.error === x.error);
      if (!known) broken.push({ error: x.error, tables: [r.name] });
      else if (!known.tables.includes(r.name)) known.tables.push(r.name);
    }

    const wrong = mine.filter((x) => (x.actor === "visitor" || x.actor === "stranger") && !x.promote && !x.join && x.outcome === "allowed" && expected(intent, x.actor, x.op, x.state) === false);
    const byOp = (ops: Op[]) => wrong.filter((x) => ops.includes(x.op));
    const build = (hits: ProbeResult[], kind: Finding["kind"], severity: (who: "visitor" | "stranger", cols: string[]) => Severity, title: (who: string) => string, sure = intent.sure) => {
      const who = hits.some((h) => h.actor === "visitor") ? "visitor" : "stranger";
      const ops = [...new Set(hits.map((h) => h.op))];
      const actors = [...new Set(hits.map((h) => h.actor))];
      const read = hits.find((h) => h.op === "read")?.sample?.[0];
      const cols = intent.sensitive.filter((c) => !read || (read[c] !== null && read[c] !== undefined));
      const why = cause(r, ops, actors);
      push({ table: r.name, severity: severity(who, cols), kind, title: title(WHO[who]), cause: why.text, probes: hits.map((h) => h.id), actors, ops, columns: kind === "leak" ? cols : [], policies: why.policies, evidence: read, sure, question: intent.question });
    };

    const what = intent.class === "personal" || intent.class === "shared" ? `other people's ${words(r.name)}` : words(r.name);
    const reads = byOp(["read"]);
    if (reads.length) {
      const labels = [...new Set(intent.sensitive.map((c) => sensitivity(c)).filter(Boolean))] as string[];
      build(reads, "leak", (_who, cols) => (cols.length ? "critical" : "high"), (who) => `${who} can read ${what}${labels.length ? `, including ${list(labels)}` : ""}.`);
    }
    // Writing to somebody else's row is wrong whatever the table is for, so doubts about who may read it do not matter.
    const writes = byOp(["change", "delete"]);
    if (writes.length) {
      const ops = [...new Set(writes.map((w) => VERB[w.op]))];
      build(writes, "tamper", (who) => (who === "visitor" ? "critical" : "high"), (who) => `${who} can ${list(ops)} ${r.owner ? `other people's ${words(r.name)}` : words(r.name)}.`, r.owner ? true : writes.some((w) => w.actor === "visitor"));
    }
    const adds = byOp(["add"]);
    if (adds.length) {
      build(adds, "forge", () => "medium", (who) => (r.owner?.kind === "direct" ? `${who} can create ${words(r.name)} in somebody else's name.` : `${who} can add rows to ${words(r.name)}.`), r.owner ? r.owner.kind === "direct" : adds.some((a) => a.actor === "visitor") && intent.sure);
    }

    const join = mine.find((x) => x.join && x.outcome === "allowed");
    if (join) {
      const why = cause(r, ["add"], ["stranger"]);
      push({ table: r.name, severity: "high", kind: "join", title: `Any signed-up user can add themselves to somebody else's ${words(r.name).replace(/\bmembers?\b/, "").trim() || "team"} without an invitation.`, cause: why.policies.length ? `The rule ${list(why.policies.map((p) => `"${p}"`))} checks that people add themselves, not that somebody invited them.` : why.text, probes: [join.id], actors: ["stranger"], ops: ["add"], columns: [], policies: why.policies, sure: false });
    }

    const hidden = privateColumns(r, intent.sensitive);
    if (intent.class === "public" && hidden.length) {
      const hits = mine.filter((x) => (x.actor === "visitor" || x.actor === "stranger") && x.op === "read" && x.outcome === "allowed");
      const cols = hidden.filter((c) => hits.some((h) => h.sample?.some((s) => s[c] !== null && s[c] !== undefined)));
      if (hits.length && cols.length) {
        const who = hits.some((h) => h.actor === "visitor") ? "visitor" : "stranger";
        const labels = [...new Set(cols.map((c) => sensitivity(c) ?? "private details"))];
        push({
          table: r.name,
          severity: labels.some((l) => l !== "contact details" && l !== "location") || who === "visitor" ? "critical" : "high",
          kind: "column_leak",
          title: `${WHO[who]} can read everybody's ${list(labels)} (${list(cols)}) from ${words(r.name)}.`,
          cause: "The table is meant to be public, but rules work on whole rows, so its private columns are public too.",
          probes: hits.map((h) => h.id),
          actors: hits.map((h) => h.actor),
          ops: ["read"],
          columns: cols,
          policies: [],
          evidence: hits[0].sample?.[0],
          sure: intent.sure,
        });
      }
    }

    const raised = mine.filter((x) => x.promote && x.outcome === "allowed" && PRIVILEGE_COLUMN.test(x.promote));
    if (raised.length) {
      const cols = raised.map((x) => x.promote!);
      const power = (c: string) => /role|admin|staff|moderator|permission|access/i.test(c);
      // A role column is power when the project's own rules or functions look at it. Elsewhere it
      // may be a job title on a badge, unless it sits on the account itself.
      const admin = cols.some((c) => power(c) && new RegExp(`\\b${c}\\b`, "i").test(cat.logic));
      const account = r.primaryKey.some((k) => r.userColumns.includes(k)) || /profile|user|member|account|customer/i.test(r.name);
      push({
        table: r.name,
        severity: admin ? "critical" : "high",
        kind: "self_promotion",
        title: admin ? `Any signed-up user can make themselves an admin by editing ${list(cols)} on their own ${words(r.name)} row.` : `Any signed-up user can set their own ${list(cols.map(words))} by editing their ${words(r.name)} row.`,
        cause: "People may edit their own row, and nothing limits which columns they may edit.",
        probes: raised.map((x) => x.id),
        actors: ["stranger"],
        ops: ["change"],
        columns: cols,
        policies: r.policies.filter((p) => p.permissive && covers(p, "change")).map((p) => p.name),
        sure: admin || account,
      });
    }
  }
  findings.sort((a, b) => Number(b.sure) - Number(a.sure) || ORDER[a.severity] - ORDER[b.severity] || a.table.localeCompare(b.table));
  broken.sort((a, b) => b.tables.length - a.tables.length);
  return { findings, broken };
}
