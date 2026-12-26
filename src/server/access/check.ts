import type { AgentRun } from "../agents/common";
import { runCartographer } from "../agents/cartographer";
import { runRepairer } from "../agents/repairer";
import type { LlmContext } from "../llm/providers";
import { readCatalog } from "./catalog";
import { findLeaks } from "./findings";
import { buildCalls, callable, EndlessFunctionError, findFunctionLeaks, legitimateCalls, mayHang, reachedByCalls, runCalls, type CallResult } from "./functions";
import { applyAnswers, expected, readIntents, type IntentOptions } from "./intent";
import { populate } from "./populate";
import { buildProbes, runProbes } from "./probes";
import { rebuildProject, uncertainFunctions, uncertainTables, type RebuildResult } from "./rebuild";
import { appChanges, legitimateProbes, repairFunction, repairWithRules, type AccessState } from "./repair";
import { createSupabaseSandbox } from "./supabase-shim";
import { OPS, type AccessCatalog, type Answers, type BreakIn, type BrokenRule, type Finding, type GateResult, type IntentClass, type Judging, type Op, type ProbeResult, type ProjectFile, type TableFix, type TableIntent } from "./types";
import { mergeStatements, verifyFixes, type Verification } from "./verify";

/** rebuild → populate → break in → judge → repair → prove, with the proof deciding every retry. */

export type CheckStage = "rebuild" | "populate" | "break_in" | "judge" | "repair" | "prove" | "done";

export type CheckEvent =
  | { type: "stage"; stage: CheckStage }
  | { type: "note"; agent: string; message: string; model?: string; detail?: string; ms?: number }
  | { type: "gates"; iteration: number; gates: GateResult[] };

export interface CheckOptions extends IntentOptions {
  /** What the developer said about the open doors of an earlier run, by finding id. */
  answers?: Answers;
  onEvent?: (e: CheckEvent) => void;
  signal?: AbortSignal;
  maxIterations?: number;
  /** Leaves functions out. Set when one of them never came back. */
  withoutFunctions?: boolean;
}

/** One cell per operation: may this caller do it, and was that intended? */
export type AccessRow = Record<Op, { before: boolean; after: boolean; intended: boolean } | null>;

export interface TableReport {
  table: string;
  kind: "table" | "view";
  class: IntentClass | "view";
  reason: string;
  sure: boolean;
  question?: TableIntent["question"];
  sensitive: string[];
  visitor: AccessRow;
  stranger: AccessRow;
  /** What the person the row belongs to can do: a closed door must still open for them. */
  owner: AccessRow;
}

/** A function that skips the rules and that the API offers to people. */
export interface FunctionReport {
  fn: string;
  /** Who may call it before the fix. */
  callers: "anyone" | "user";
  verdict: "bad" | "ask" | "fine" | "untried";
  /** Why it could not be tried. */
  note?: string;
}

/** `fixed`: the fix closes it. True for a question too, when repairing its table settled it on the way. */
export type FindingReport = Omit<Finding, "evidence"> & { fixed: boolean; breakIn: BreakIn | null };

export interface AccessReport {
  status: "clean" | "fixed" | "partly_fixed" | "questions" | "not_fixed";
  tables: TableReport[];
  /** Missing in reports from before functions were checked. */
  functions?: FunctionReport[];
  findings: FindingReport[];
  /** Doors the developer left open on purpose. Missing in reports from before that was asked. */
  accepted?: { id: string; title: string }[];
  broken: BrokenRule[];
  fixes: TableFix[];
  gates: GateResult[];
  iterations: { iteration: number; author: "llm" | "rules"; passed: boolean; failures: string[] }[];
  /** The migration to run, helpers first. */
  migration: string;
  rollback: string;
  appChanges: string[];
  rebuild: Omit<RebuildResult, "issues"> & { issues: { path: string; error: string; statement: string }[] };
  unfilled: { table: string; error: string }[];
  stats: { tables: number; attempts: number; attemptsAfter: number; durationMs: number; tokens: number; models: string[] };
}

export class EmptyProjectError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmptyProjectError";
  }
}

const ROW_COLUMNS = 14;

/** The request to show for a finding: a visitor's before a stranger's, a read before a write. */
function breakInOf(f: Finding, evidence: Finding["evidence"], before: ProbeResult[], after: ProbeResult[] | null): BreakIn | null {
  const mine = before.filter((x) => f.probes.includes(x.id));
  const best = mine.sort((a, b) => Number(b.actor === "visitor") - Number(a.actor === "visitor") || OPS.indexOf(a.op) - OPS.indexOf(b.op) || Number(a.state === "published") - Number(b.state === "published"))[0];
  if (!best) return null;
  const now = after?.find((x) => x.id === best.id);
  const seen = best.op === "read" ? (evidence ?? best.sample?.[0]) : undefined;
  return {
    actor: best.actor as BreakIn["actor"],
    op: best.op,
    sql: best.shown,
    before: { rows: best.rows, row: seen ? Object.fromEntries(Object.entries(seen).filter(([, v]) => v !== null).slice(0, ROW_COLUMNS).map(([k, v]) => [k, typeof v === "string" && v.length > 120 ? `${v.slice(0, 119)}…` : v])) : null },
    after: now ? { rows: now.outcome === "allowed" ? now.rows : 0, refused: now.error ?? null } : null,
  };
}

/** The same for a function: what came back, or what was different afterwards. */
function callInOf(f: Finding, evidence: Finding["evidence"], before: CallResult[], after: CallResult[] | null): BreakIn | null {
  const best = before.filter((c) => f.probes.includes(c.id)).sort((a, b) => Number(b.actor === "visitor") - Number(a.actor === "visitor"))[0];
  if (!best) return null;
  const now = after?.find((c) => c.id === best.id);
  const touched = (c: CallResult) => (f.kind === "function_leak" ? c.values.flat().length : c.effects.filter((e) => e.whose && (f.kind === "function_forge") === (e.what === "added")).length);
  const row = evidence && Object.fromEntries(Object.entries(evidence).filter(([, v]) => v !== null).sort(([a], [b]) => Number(f.columns.includes(b)) - Number(f.columns.includes(a))).slice(0, ROW_COLUMNS));
  const first = best.effects.find((e) => e.whose && (f.kind === "function_forge") === (e.what === "added"));
  const op: Op = f.kind === "function_leak" ? "read" : first?.what === "deleted" ? "delete" : first?.what === "added" ? "add" : f.ops[0];
  return { actor: best.actor as BreakIn["actor"], op, sql: best.shown, before: { rows: Math.max(1, touched(best)), row: row ?? null }, after: now ? { rows: 0, refused: now.error ?? null } : null };
}

function functionReports(cat: AccessCatalog, calls: CallResult[], findings: Finding[], skipped: boolean): FunctionReport[] {
  return cat.functions.filter(callable).map((fn) => {
    const mine = calls.filter((c) => c.fn === fn.label && (c.actor === "visitor" || c.actor === "stranger"));
    const found = findings.filter((f) => f.table === fn.label);
    const note = skipped ? "A function of this project never finished, so none was called." : mayHang(fn) ? "It has a loop or a pause that the sandbox could not stop." : mine.every((c) => c.outcome === "failed") ? `It could not run here: ${mine[0]?.error ?? "no reason given"}` : undefined;
    return { fn: fn.label, callers: fn.callers.anon ? "anyone" : "user", verdict: found.some((f) => f.sure) ? "bad" : found.length ? "ask" : note ? "untried" : "fine", note };
  });
}

const script = (statements: string[]) => statements.map((s) => `${s};`).join("\n");

function migrationScript(fixes: TableFix[]): string {
  const merged = mergeStatements(fixes);
  return fixes
    .map((f) => {
      const mine = merged.filter((m) => m.table === f.table).map((m) => m.sql);
      return mine.length ? `-- ${f.table}: ${f.summary}\n${script(mine)}` : "";
    })
    .filter(Boolean)
    .join("\n\n");
}

/** A function that never ends takes the whole sandbox with it. Then everything else is checked in a new one. */
export async function runAccessCheck(files: ProjectFile[], llm: LlmContext, opts: CheckOptions = {}): Promise<AccessReport> {
  try {
    return await checkOnce(files, llm, opts);
  } catch (e) {
    if (!(e instanceof EndlessFunctionError) || opts.withoutFunctions || opts.signal?.aborted) throw e;
    opts.onEvent?.({ type: "note", agent: "Intruder", message: "One of the functions never finished. Starting again without them." });
    return checkOnce(files, llm, { ...opts, withoutFunctions: true });
  }
}

async function checkOnce(files: ProjectFile[], llm: LlmContext, opts: CheckOptions): Promise<AccessReport> {
  const t0 = performance.now();
  const emit = opts.onEvent ?? (() => undefined);
  const stop = () => {
    if (opts.signal?.aborted) throw opts.signal.reason instanceof Error ? opts.signal.reason : new Error("The check was cancelled.");
  };
  const usage = { tokens: 0, models: new Set<string>() };
  const count = (runs: AgentRun<unknown>[]) => {
    for (const r of runs) {
      usage.tokens += r.tokens;
      if (r.author === "llm") usage.models.add(r.model);
    }
  };

  emit({ type: "stage", stage: "rebuild" });
  const sb = await createSupabaseSandbox();
  const onAbort = () => sb.close();
  opts.signal?.addEventListener("abort", onAbort);
  try {
    const rebuild = await rebuildProject(sb, files);
    stop();
    const cat = await readCatalog(sb);
    const tables = cat.relations.filter((r) => r.kind === "table");
    if (!tables.length) throw new EmptyProjectError(rebuild.issues[0] ? `No table could be created. First problem: ${rebuild.issues[0].error}` : "These files create no tables in the public schema.");
    emit({ type: "note", agent: "Builder", message: `Rebuilt ${tables.length} table${tables.length === 1 ? "" : "s"} from ${files.length} migration file${files.length === 1 ? "" : "s"}; ${rebuild.relevantApplied} of ${rebuild.relevant} access-related statements ran.` });

    emit({ type: "stage", stage: "populate" });
    const pop = await populate(sb, cat);
    emit({ type: "note", agent: "Builder", message: `Moved in two unrelated customers, Alice and Sam, with ${pop.rows.length} rows between them.` });
    stop();

    emit({ type: "stage", stage: "break_in" });
    const t1 = performance.now();
    const results = await runProbes(sb, cat, buildProbes(cat, pop));
    const got = results.filter((x) => (x.actor === "visitor" || x.actor === "stranger") && x.outcome === "allowed").length;
    emit({ type: "note", agent: "Intruder", message: `Tried ${results.length} requests as five different people; ${got} got through as a visitor or a stranger.`, ms: Math.round(performance.now() - t1) });
    const t2 = performance.now();
    const calls = opts.withoutFunctions ? [] : await runCalls(sb, cat, pop, buildCalls(cat, pop));
    const called = new Set(calls.map((c) => c.fn)).size;
    if (called) emit({ type: "note", agent: "Intruder", message: `Called ${called} function${called === 1 ? "" : "s"} that skip${called === 1 ? "s" : ""} the rules, ${calls.length} times as the same people.`, ms: Math.round(performance.now() - t2) });
    stop();

    emit({ type: "stage", stage: "judge" });
    const byRules = readIntents(cat, pop, opts);
    const map = await runCartographer(llm, cat, results, byRules, opts, reachedByCalls(cat, pop, calls));
    count(map.runs);
    for (const r of map.runs) emit({ type: "note", agent: "Cartographer", model: r.model, ms: r.latencyMs, message: `Decided what ${r.value.length} reachable table${r.value.length === 1 ? " is" : "s are"} for.`, detail: r.value.map((i) => `${i.table}: ${i.class}${i.sure ? "" : " (not sure)"}. ${i.reason}`).join("\n") });
    const intents = applyAnswers(map.intents, cat, opts.answers);
    const judging: Judging = { uncertain: new Set([...uncertainTables(rebuild, tables.map((t) => t.name)), ...uncertainFunctions(rebuild, cat.functions)]), openSignup: opts.openSignup, answers: opts.answers };
    const { findings, accepted, broken } = findLeaks(cat, pop, intents, results, judging);
    const byCall = findFunctionLeaks(cat, pop, intents, calls, judging);
    const tableAccepted = [...accepted];
    accepted.push(...byCall.accepted);
    // Proven ones first, and tables before functions within each half.
    findings.push(...byCall.findings);
    findings.sort((a, b) => Number(b.sure) - Number(a.sure));
    const certain = findings.filter((f) => f.sure);
    emit({ type: "note", agent: "Judge", message: certain.length ? `${certain.length} proven problem${certain.length === 1 ? "" : "s"}, ${findings.length - certain.length} question${findings.length - certain.length === 1 ? "" : "s"}.` : findings.length ? `Nothing proven, ${findings.length} question${findings.length === 1 ? "" : "s"}.` : "Nobody got anywhere they should not be." });
    stop();

    const legit = await legitimateProbes(sb, cat, pop, intents, results, findings, tableAccepted);
    const state: AccessState = { sb, cat, pop, intents, results, findings, judging, legit, calls, legitCalls: legitimateCalls(calls, findings, byCall.accepted) };
    const isFunction = (t: string) => cat.functions.some((f) => f.label === t);
    // Functions come last: what they have to respect are the repaired rules.
    const targets = [...new Set(certain.map((f) => f.table))].sort((a, b) => Number(isFunction(a)) - Number(isFunction(b)));
    const iterations: AccessReport["iterations"] = [];
    let fixes: TableFix[] = [];
    let proof: Verification | null = null;

    if (targets.length) {
      const max = opts.maxIterations ?? 3;
      const feedback = new Map<string, { statements: string[]; failures: string[] }>();
      let open = targets;
      for (let i = 1; i <= max && open.length; i++) {
        emit({ type: "stage", stage: "repair" });
        // The model gets the first tries; the last one always belongs to the rule engine.
        const askModel = llm.enabled && i < max;
        const written = askModel ? await runRepairer(llm, state, { tables: open.filter((t) => !isFunction(t)), feedback: i > 1 ? feedback : undefined, rotation: i - 1 }) : { fixes: [], runs: [] };
        count(written.runs);
        for (const r of written.runs) if (r.value.length) emit({ type: "note", agent: "Repairer", model: r.model, ms: r.latencyMs, message: `Wrote new rules for ${r.value.map((f) => f.table).join(", ")}.`, detail: script(r.value.flatMap((f) => f.statements)) });
        const next = fixes.filter((f) => !open.includes(f.table));
        const ruled: string[] = [];
        for (const t of open) {
          let f: TableFix | null | undefined = written.fixes.find((x) => x.table === t);
          if (!f) {
            f = await (isFunction(t) ? repairFunction(state, t, next.filter((x) => !isFunction(x.table))) : repairWithRules(state, t)).catch((e: Error) => {
              emit({ type: "note", agent: "Repairer", model: "rule-engine", message: `Could not repair ${t}: ${e.message}` });
              return null;
            });
            if (f) ruled.push(t);
          }
          if (f) next.push(f);
        }
        if (ruled.length) emit({ type: "note", agent: "Repairer", model: "rule-engine", message: `The rule engine wrote the rules for ${ruled.join(", ")}.` });
        stop();
        fixes = next;
        if (!fixes.length) break;

        emit({ type: "stage", stage: "prove" });
        proof = await verifyFixes(state, fixes);
        iterations.push({ iteration: i, author: written.fixes.length ? "llm" : "rules", passed: proof.passed, failures: proof.failures.map((f) => f.text) });
        emit({ type: "gates", iteration: i, gates: proof.gates });
        if (proof.passed) break;
        const guilty = new Set(proof.failures.map((f) => f.table).filter((t): t is string => Boolean(t)));
        // Blame that points at no table: retry everything that is not proven on its own.
        open = guilty.size ? [...guilty] : fixes.map((f) => f.table);
        for (const t of open) feedback.set(t, { statements: fixes.find((f) => f.table === t)?.statements ?? [], failures: proof.failures.filter((f) => f.table === t || !f.table).map((f) => f.text) });
        if (!askModel) break;
      }

      // Ship only what is proven. A model's rules that still fail get one try by the rule engine;
      // after that the table is left out and the rest is proven again.
      for (let guard = 0; proof && !proof.passed && fixes.length && guard < 6; guard++) {
        const guilty = new Set(proof.failures.map((f) => f.table).filter((t): t is string => Boolean(t)));
        const rest: TableFix[] = [];
        const ruled: string[] = [];
        for (const f of fixes) {
          if (guilty.size && !guilty.has(f.table)) rest.push(f);
          else if (f.author === "llm") {
            const own = await repairWithRules(state, f.table).catch(() => null);
            if (!own) continue;
            rest.push(own);
            ruled.push(f.table);
          }
        }
        stop();
        fixes = rest;
        proof = fixes.length ? await verifyFixes(state, fixes) : null;
        if (!ruled.length || !proof) continue;
        emit({ type: "note", agent: "Repairer", model: "rule-engine", message: `The rule engine took over ${ruled.join(", ")}.` });
        iterations.push({ iteration: iterations.length + 1, author: "rules", passed: proof.passed, failures: proof.failures.map((f) => f.text) });
        emit({ type: "gates", iteration: iterations.length, gates: proof.gates });
      }
      if (proof && !proof.passed) {
        fixes = [];
        proof = null;
      }
    }

    const fixedTables = new Set(fixes.map((f) => f.table));
    const after = proof?.after?.results ?? results;
    const callsAfter = proof?.after?.calls ?? calls;
    const remaining = proof?.after?.findings ?? findings;
    const intentOf = new Map(intents.map((i) => [i.table, i]));
    const row = (table: string, actor: "visitor" | "stranger" | "owner"): AccessRow => {
      const cell = (op: Op) => {
        const find = (list: ProbeResult[]) => list.find((x) => x.table === table && x.actor === actor && x.op === op && x.state === "default" && !x.promote && !x.join);
        const b = find(results);
        if (!b) return null;
        const intent = intentOf.get(table);
        return { before: b.outcome === "allowed", after: (find(after) ?? b).outcome === "allowed", intended: intent ? expected(intent, actor, op, "default") === true : true };
      };
      return Object.fromEntries(OPS.map((op) => [op, cell(op)])) as AccessRow;
    };
    const left = certain.filter((f) => !fixedTables.has(f.table));
    const status: AccessReport["status"] = !findings.length ? "clean" : !certain.length ? "questions" : !fixes.length ? "not_fixed" : left.length ? "partly_fixed" : "fixed";
    emit({ type: "stage", stage: "done" });
    return {
      status,
      tables: cat.relations.map((r) => {
        const i = intentOf.get(r.name);
        return { table: r.name, kind: r.kind, class: i?.class ?? "view", reason: i?.reason ?? "", sure: i?.sure ?? true, question: i?.question, sensitive: i?.sensitive ?? [], visitor: row(r.name, "visitor"), stranger: row(r.name, "stranger"), owner: row(r.name, "owner") };
      }),
      findings: findings.map(({ evidence, ...f }) => {
        const fixed = fixedTables.has(f.table) && !remaining.some((x) => x.id === f.id && (x.sure || !f.sure));
        return { ...f, fixed, breakIn: isFunction(f.table) ? callInOf(f, evidence, calls, fixed ? callsAfter : null) : breakInOf(f, evidence, results, fixed ? after : null) };
      }),
      functions: functionReports(cat, calls, findings, Boolean(opts.withoutFunctions)),
      accepted: accepted.map(({ id, title }) => ({ id, title })),
      broken,
      fixes,
      gates: proof?.gates ?? [],
      iterations,
      migration: migrationScript(fixes),
      rollback: script(proof?.rollback ?? []),
      appChanges: appChanges(fixes, findings),
      rebuild: { ...rebuild, issues: rebuild.issues.map(({ path, error, statement }) => ({ path, error, statement })) },
      unfilled: pop.skipped,
      stats: { tables: tables.length, attempts: results.length + calls.length, attemptsAfter: (proof?.after?.results.length ?? 0) + (proof?.after?.calls.length ?? 0), durationMs: Math.round(performance.now() - t0), tokens: usage.tokens, models: [...usage.models] },
    };
  } finally {
    opts.signal?.removeEventListener("abort", onAbort);
    sb.close();
  }
}
