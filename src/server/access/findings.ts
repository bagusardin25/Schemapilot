import { decidesBy } from "./catalog";
import { accountWide, appliesTo, callerOnly, covers, expected, knowsAdmins, misnamedServerRule, privateColumns, sensitivity, weighsVisibility } from "./intent";
import { allowedValues } from "./probes";
import type { Population } from "./populate";
import { PEOPLE } from "./supabase-shim";
import type { AccessCatalog, Actor, BrokenRule, Finding, Judging, Op, PolicyInfo, ProbeResult, Relation, Severity, TableIntent } from "./types";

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

/** The rules that let these attempts through. None when nothing is enforced. */
function doorsOf(r: Relation, hits: ProbeResult[]): PolicyInfo[] {
  if (!r.rls) return [];
  const names = new Set(hits.flatMap((h) => h.through ?? []));
  if (names.size) return r.policies.filter((p) => p.permissive && names.has(p.name));
  return r.policies.filter((p) => p.permissive && hits.some((h) => covers(p, h.op) && appliesTo(p, h.actor)));
}

function cause(r: Relation, hits: ProbeResult[]): { text: string; policies: string[] } {
  if (!r.rls) return { text: r.policies.length ? "Rules are written for this table, but Row Level Security was never switched on, so none of them applies." : "Row Level Security is switched off for this table, so the API hands it to everybody.", policies: [] };
  const rules = doorsOf(r, hits);
  const wrong = rules.find(misnamedServerRule);
  if (wrong) return { text: `The rule "${wrong.name}" sounds like it is only for the server, but it applies to every caller.`, policies: rules.map((p) => p.name) };
  const open = rules.filter((p) => /^\(*\s*true\s*\)*$/i.test(p.using ?? p.check ?? ""));
  if (open.length) return { text: `The rule${open.length > 1 ? "s" : ""} ${list(open.map((p) => `"${p.name}"`))} ${open.length > 1 ? "are" : "is"} always true, so everybody gets through.`, policies: open.map((p) => p.name) };
  const many = rules.length > 1;
  return { text: rules.length ? `The rule${many ? "s" : ""} ${list(rules.map((p) => `"${p.name}"`))} let${many ? "" : "s"} them through without checking whose row it is.` : "No rule stops it.", policies: rules.map((p) => p.name) };
}

const ORDER: Record<Severity, number> = { critical: 0, high: 1, medium: 2 };

/** A row that is delivered to its owner: somebody else creating it is how it works. */
const DELIVERED = /notif|alert|invit|request/i;
const WRITER = /author|creat|sender|from|owner/i;

const POWER = /role|admin|staff|moderator|permission|access/i;
const POWERFUL_VALUE = /admin|owner|super|staff|moderator|manager/i;
/** A role everybody starts with is a rank, not a job title. */
const STARTING_RANK = /^'(?:user|member|customer|client|viewer|guest|student|subscriber|basic|free)'/i;

/** `accepted` holds the doors the developer left open on purpose. */
export function findLeaks(cat: AccessCatalog, pop: Population, intents: TableIntent[], results: ProbeResult[], judging: Judging = {}): { findings: Finding[]; accepted: Finding[]; broken: BrokenRule[] } {
  const { uncertain = new Set<string>(), openSignup, answers = {} } = judging;
  const findings: Finding[] = [];
  const accepted: Finding[] = [];
  const broken: BrokenRule[] = [];
  const intentOf = new Map(intents.map((i) => [i.table, i]));
  const push = (f: Omit<Finding, "id">) => {
    const id = `${f.table}:${f.kind}`;
    // Whoever may read every row may read its private columns too.
    if (answers[id] === "keep" || (f.kind === "column_leak" && answers[`${f.table}:leak`] === "keep")) return void accepted.push({ ...f, id });
    const sure = answers[id] === "close" || (f.sure && !uncertain.has(f.table));
    const question = sure ? undefined : f.question === "signup" && openSignup !== true ? "signup" : "purpose";
    // "I invite people" answers this one: every account belongs to somebody the developer let in.
    if (question === "signup" && openSignup === false) return;
    findings.push({ ...f, sure, question, id });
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
    const build = (hits: ProbeResult[], kind: Finding["kind"], severity: (who: "visitor" | "stranger", cols: string[]) => Severity, title: (who: string) => string, sure = intent.sure, question = intent.question) => {
      const who = hits.some((h) => h.actor === "visitor") ? "visitor" : "stranger";
      const ops = [...new Set(hits.map((h) => h.op))];
      const actors = [...new Set(hits.map((h) => h.actor))];
      const read = hits.find((h) => h.op === "read")?.sample?.[0];
      const cols = intent.sensitive.filter((c) => !read || (read[c] !== null && read[c] !== undefined));
      const why = cause(r, hits);
      push({ table: r.name, severity: severity(who, cols), kind, title: title(WHO[who]), cause: why.text, probes: hits.map((h) => h.id), actors, ops, columns: kind === "leak" ? cols : [], policies: why.policies, evidence: read, sure, question });
    };
    const byVisitor = (hits: ProbeResult[]) => hits.some((h) => h.actor === "visitor");
    // Rules that let every account in, though their name says they are for the team.
    const forTeam = (hits: ProbeResult[]) => doorsOf(r, hits).some(misnamedServerRule);
    // Rules that ask only who is calling: an account is enough, or being let into the app is.
    const everyAccount = (hits: ProbeResult[]) => {
      const doors = doorsOf(r, hits);
      return doors.some((p) => hits.some((h) => accountWide(p, h.op))) || (doors.length > 0 && doors.every((p) => hits.some((h) => covers(p, h.op) && callerOnly(p, h.op, r))));
    };

    const what = intent.class === "personal" || intent.class === "shared" ? `other people's ${words(r.name)}` : words(r.name);
    const reads = byOp(["read"]);
    if (reads.length) {
      const labels = [...new Set(intent.sensitive.map((c) => sensitivity(c)).filter(Boolean))] as string[];
      const doors = doorsOf(r, reads);
      const explicit = doors.some((p) => misnamedServerRule(p) || accountWide(p, "read"));
      const knowingly = !explicit && doors.some((p) => weighsVisibility(p, r.name));
      const gated = !explicit && !byVisitor(reads) && everyAccount(reads);
      build(reads, "leak", (_who, cols) => (cols.length ? "critical" : "high"), (who) => `${who} can read ${what}${labels.length ? `, including ${list(labels)}` : ""}.`, intent.sure && !knowingly && (!gated || openSignup === true), gated ? "signup" : intent.question);
    }
    // Without an account nobody should write to these rows, whatever the table is for. For people
    // with one it depends: colleagues may well edit each other's rows when every account is a colleague.
    const writes = byOp(["change", "delete"]);
    if (writes.length) {
      const ops = [...new Set(writes.map((w) => VERB[w.op]))];
      const trivial = intent.class === "internal" && !r.owner && !intent.sensitive.length;
      const team = forTeam(writes);
      const wide = team || everyAccount(writes);
      const guarded = Boolean(r.owner) || team || intent.class !== "public";
      const sure = byVisitor(writes) || (r.owner && !wide) || (wide && guarded && openSignup === true) || (team && knowsAdmins(cat));
      build(writes, "tamper", (who) => (who === "visitor" && !trivial ? "critical" : "high"), (who) => `${who} can ${list(ops)} ${r.owner ? `other people's ${words(r.name)}` : words(r.name)}.`, sure, !byVisitor(writes) && wide && guarded ? "signup" : "purpose");
    }
    // Where colleagues may edit each other's rows, adding one in a colleague's name is no different.
    const colleagues = writes.length > 0 && !byVisitor(writes) && everyAccount(writes);
    const adds = byOp(["add"]);
    if (adds.length) {
      const direct = r.owner?.kind === "direct" ? r.owner.column : null;
      const delivered = direct !== null && DELIVERED.test(r.name) && !WRITER.test(direct);
      const team = !direct && forTeam(adds);
      const guarded = team || (intent.class !== "public" && everyAccount(adds));
      const sure = direct ? byVisitor(adds) || (!delivered && (!colleagues || openSignup === true)) : !r.owner && ((byVisitor(adds) && intent.sure) || (guarded && openSignup === true) || (team && knowsAdmins(cat)));
      build(adds, "forge", () => "medium", (who) => (delivered ? `${who} can create ${words(r.name)} for other people.` : direct ? `${who} can create ${words(r.name)} in somebody else's name.` : `${who} can add rows to ${words(r.name)}.`), sure, !byVisitor(adds) && (direct ? colleagues && !delivered : guarded) ? "signup" : "purpose");
    }

    const join = mine.find((x) => x.join && x.outcome === "allowed");
    if (join) {
      const why = cause(r, [join]);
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

    const raised = mine.filter((x) => x.promote && x.outcome === "allowed");
    if (raised.length) {
      const cols = raised.map((x) => x.promote!);
      const flag = (c: string) => r.columns.find((x) => x.name === c)?.category === "B";
      // A role is power when the project's rules look at it or when it can say "admin". Anywhere
      // else it may be a job title on a public profile.
      const admin = cols.filter((c) => POWER.test(c) && (flag(c) || decidesBy(cat, r.name, c) || allowedValues(r, c).some((v) => POWERFUL_VALUE.test(v))));
      const vague = cols.every((c) => POWER.test(c) && !STARTING_RANK.test(r.columns.find((x) => x.name === c)?.defaultExpr ?? "")) && !admin.length;
      // One row per person is the account itself; a balance on anything else may be their own notes.
      const account = r.constraints.some((k) => (k.type === "p" || k.type === "u") && k.columns.length === 1 && r.userColumns.includes(k.columns[0])) || cat.memberTables.includes(r.name) || /profile|^(?:app_)?users?$|^members?$|^customers?$/i.test(r.name);
      // Naming the column in GRANT UPDATE (…) is a decision, not an oversight.
      const granted = cols.every((c) => r.acl.some((a) => a.role === "authenticated" && a.privilege === "UPDATE" && a.column === c));
      const inTeam = raised.some((x) => x.actor === "teammate");
      const anybody = inTeam ? "Any member" : "Any signed-up user";
      push({
        table: r.name,
        severity: admin.length && !inTeam ? "critical" : "high",
        kind: "self_promotion",
        title: admin.length ? `${anybody} can make themselves an admin${inTeam ? " of the team" : ""} by editing ${list(admin)} on their own ${words(r.name)} row.` : `${anybody} can set their own ${list(cols.map(words))} by editing their ${words(r.name)} row.`,
        cause: "People may edit their own row, and nothing limits which columns they may edit.",
        probes: raised.map((x) => x.id),
        actors: [inTeam ? "teammate" : "stranger"],
        ops: ["change"],
        columns: cols,
        policies: r.policies.filter((p) => p.permissive && covers(p, "change")).map((p) => p.name),
        sure: account && !vague && !granted,
      });
    }
  }
  findings.sort((a, b) => Number(b.sure) - Number(a.sure) || ORDER[a.severity] - ORDER[b.severity] || a.table.localeCompare(b.table));
  broken.sort((a, b) => b.tables.length - a.tables.length);
  return { findings, accepted, broken };
}
