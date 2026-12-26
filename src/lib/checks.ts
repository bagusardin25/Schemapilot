import type { AccessReport, AccessRow, CheckEvent, CheckStage, FindingReport, FunctionReport, TableReport } from "@/server/access/check";
import type { Answer, Answers, Op } from "@/server/access/types";

/**
 * What the browser and POST /api/checks say to each other, and how a report is put into words.
 * Only types come from the server, so this file is safe in client bundles.
 */

export type { AccessReport, Answer, Answers, FindingReport, FunctionReport, TableReport };

export type Signup = "open" | "closed";

/** What the developer knows and the database does not. */
export interface Said {
  /** Can anybody create an account? */
  signup?: Signup;
  /** Which open doors are a mistake and which are not, by finding id. */
  answers?: Answers;
}

export type CheckSource =
  | { kind: "repo"; repo: string; sha: string; folder: string; files: number; warnings: string[] }
  | { kind: "sample"; sample: string; files: number }
  | { kind: "paste"; files: number };

export type CheckReport = AccessReport & Said & {
  id: string;
  title: string;
  createdAt: string;
  source: CheckSource;
  /** What each agent did, in order. */
  activity: ActivityNote[];
};

export type ActivityNote = Omit<Extract<CheckEvent, { type: "note" }>, "type">;

export type RunStage = "read" | CheckStage;

export type CheckStreamEvent =
  | { type: "accepted"; id: string; title: string; ai: boolean; aiNote?: string }
  | { type: "queued"; position: number }
  | { type: "source"; source: CheckSource }
  | { type: "stage"; stage: RunStage }
  | Exclude<CheckEvent, { type: "stage" }>
  | { type: "done"; report: CheckReport }
  | { type: "error"; code: string; message: string };

export interface CheckRequest extends Said {
  repo?: string;
  sample?: string;
  sql?: string;
}

/** Largest amount of pasted SQL, in bytes. */
export const MAX_PASTE_BYTES = 1_000_000;

/* ---------- One cell of the before/after table ---------- */

export type Verdict = "bad" | "ask" | "fine";
export interface Cell {
  label: string;
  verdict: Verdict;
}

const audience = (t: TableReport, op: Op, when: "before" | "after"): "anyone" | "user" | "closed" | null => {
  const at = (row: AccessRow) => row[op]?.[when];
  if (at(t.visitor) === undefined && at(t.stranger) === undefined) return null;
  return at(t.visitor) ? "anyone" : at(t.stranger) ? "user" : "closed";
};

function closedLabel(t: TableReport, op: Op, when: "before" | "after"): string {
  if (t.kind === "view") return "Rules apply";
  if (!t.owner[op]?.[when]) return "Server only";
  return t.class === "shared" ? "Team only" : "Owner only";
}

/** Who can do this besides the people who should, before or after the fix. */
export function cellOf(t: TableReport, op: Op, when: "before" | "after", findings: FindingReport[]): Cell | null {
  const who = audience(t, op, when);
  if (!who) return null;
  const mine = findings.filter((f) => f.table === t.table && f.ops.includes(op) && !(when === "after" && f.fixed));
  const doors = mine.filter((f) => f.kind !== "self_promotion" && f.kind !== "join");
  const open = who === "anyone" ? "Anyone" : who === "user" ? "Any user" : null;
  if (open) {
    const closed = when === "after" && op === "read" ? findings.find((f) => f.table === t.table && f.fixed) : undefined;
    if (closed?.kind === "column_leak") return { label: `${open}, public part`, verdict: "fine" };
    // A repaired view still answers everybody, each with the rows the rules behind it allow them.
    if (closed?.kind === "view_bypass") return { label: "Own rows", verdict: "fine" };
    return { label: open, verdict: doors.some((f) => f.sure) ? "bad" : doors.length ? "ask" : "fine" };
  }
  const own = mine.find((f) => f.kind === "self_promotion");
  if (own) return { label: "Own role", verdict: own.sure ? "bad" : "ask" };
  if (mine.some((f) => f.kind === "join")) return { label: "Self-join", verdict: "ask" };
  return { label: closedLabel(t, op, when), verdict: "fine" };
}

/** Tables with proven problems first, then the ones with questions, then the rest. */
export function sortTables(report: AccessReport): TableReport[] {
  const rank = (t: TableReport) => {
    const mine = report.findings.filter((f) => f.table === t.table);
    const sure = mine.filter((f) => f.sure);
    if (sure.length) return sure.some((f) => f.severity === "critical") ? 0 : 1;
    return mine.length ? 2 : 3;
  };
  return [...report.tables].sort((a, b) => rank(a) - rank(b) || a.table.localeCompare(b.table));
}

/* ---------- The verdict in words ---------- */

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Doors only the developer can judge. */
export const openQuestions = (r: AccessReport) => r.findings.filter((f) => !f.sure && !f.fixed);

/** Doors that the fix shuts on the way although the app may have used them: a public list, a contact form. */
export const settledQuestions = (r: AccessReport) =>
  r.findings.filter((f) => !f.sure && f.fixed && (f.kind === "leak" || ["public", "inbox"].includes(r.tables.find((t) => t.table === f.table)?.class ?? "")));

export interface Headline {
  tone: "ok" | "bad" | "amber";
  badge: string;
  title: string;
  text: string;
}

export function headlineOf(r: AccessReport): Headline {
  const proven = r.findings.filter((f) => f.sure);
  const fixed = proven.filter((f) => f.fixed).length;
  const questions = openQuestions(r).length;
  const ways = count(proven.length, "way in", "ways in");
  const also = questions ? ` ${count(questions, "more open door")} may be on purpose: only you know.` : "";
  const visitors = proven.filter((f) => f.actors.includes("visitor")).length;
  const one = proven.length === 1;
  const who = visitors === proven.length ? (one ? "It works without an account." : "None of them even needs an account.") : visitors ? `${visitors === 1 ? "One of them works" : `${visitors} of them work`} without an account.` : one ? "It takes nothing but an ordinary account." : "They take nothing but an ordinary account.";
  switch (r.status) {
    case "clean":
      return { tone: "ok", badge: "Nobody got in", title: "Strangers stayed out.", text: `${r.stats.attempts} requests as five different people, and nobody reached anything ${r.accepted?.length ? "except what you left open on purpose" : "that was not meant for them"}.` };
    case "questions":
      return { tone: "amber", badge: "Your call", title: questions === 1 ? "One door is open. On purpose?" : `${questions} doors are open. On purpose?`, text: `Strangers got through here, and only you know whether that is the plan. ${questions === 1 ? "If it is a mistake, say so: the next run closes it and proves it." : "Say which ones are a mistake: the next run closes them and proves it."}` };
    case "fixed":
      return { tone: "ok", badge: "Fix proven", title: `${ways}, all closed by this fix.`, text: `${who} With the fix in place the same requests are refused, and the app still works for the right people.${also}` };
    case "partly_fixed":
      return { tone: "amber", badge: `${fixed} of ${proven.length} fixed`, title: `${ways}, ${fixed} closed by this fix.`, text: `Only rules that passed all three gates are in the fix. The rest is described below, for you to decide.${also}` };
    default:
      return { tone: "bad", badge: "No proven fix", title: `${ways}, and no fix that holds.`, text: `Every rule that was tried either left the door open or locked out somebody who belongs. Nothing unproven is offered.${also}` };
  }
}

export const OP_LABEL: Record<Op, string> = { read: "Read", change: "Change", delete: "Delete", add: "Add" };

export const CLASS_LABEL: Record<TableReport["class"], string> = {
  personal: "Belongs to one person",
  shared: "Belongs to a team",
  public: "Meant for everybody",
  inbox: "Visitors send, the team reads",
  internal: "For the server only",
  view: "A view on other tables",
};

/**
 * Where to run a recorded or saved check again; null when its input was pasted and is gone.
 * Answers name tables that may be open, so they go after the #, which browsers keep to themselves.
 */
export function rerunHref(report: CheckReport, { signup, answers }: Said = report): string | null {
  const q = new URLSearchParams();
  if (report.source.kind === "sample") q.set("sample", report.source.sample);
  else if (report.source.kind === "repo") q.set("repo", `https://github.com/${report.source.repo}`);
  else return null;
  if (signup) q.set("signup", signup);
  q.set("autorun", "1");
  const said = new URLSearchParams(Object.entries(answers ?? {}));
  return `/check?${q}${said.size ? `#${said}` : ""}`;
}

/** Reads the answers back from the part of the address after the #. */
export function answersFrom(hash: string): Answers {
  const given = [...new URLSearchParams(hash.replace(/^#/, ""))].filter((e): e is [string, Answer] => /^[^:]+:[a-z_]+$/.test(e[0]) && (e[1] === "close" || e[1] === "keep"));
  return Object.fromEntries(given);
}

/** Where a finding sits on the report page; the table links there. */
export const findingDomId = (id: string) => `finding-${id.replace(/[^A-Za-z0-9_-]/g, "-")}`;
