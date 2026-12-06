import { z } from "zod";
import type { LlmContext } from "../llm/providers";
import { agentCall, oneLine, type AgentRun } from "./common";

/**
 * SynthesisAgent: turns the measured gate results into an executive summary and a rollout
 * plan. The model never writes a number: it writes {{PLACEHOLDERS}} that the engine fills
 * with measured values, and any digit outside a placeholder rejects the text (PRD: "tanpa
 * mengarang angka baru"). It never describes a patch other than the reported one either: the
 * patch's own statements are handed over as structured facts, and text that claims an index
 * the patch does not create is rejected the same way.
 */

export interface Synthesis {
  executiveSummary: string;
  rolloutSteps: string[];
}

/**
 * What the reported patch contains, read from its own SQL. This — not the loop's history, not a
 * strategy label — is the only thing a summary or a rollout step may present as "the patch".
 */
export interface PatchFacts {
  iteration: number;
  /** Executable statements per script, comments removed. Empty: the script has no statement. */
  expand: string[];
  contract: string[];
  rollback: string[];
  /** Indexes the patch creates (the CREATE INDEX statements of expand and contract). */
  createdIndexes: { name: string; table: string; composite: boolean; origin: "migration" | "advisor" | "agent" | "patch" }[];
  /** Existing indexes the patch removes with DROP INDEX. */
  droppedExistingIndexes: string[];
  /** Indexes of the migration as written that the patch leaves out: they are never created. */
  omittedIndexes: { name: string; reason: string }[];
  /** READ queries the patch ships rewritten. */
  rewrittenQueries: { queryId: string; note: string }[];
  /** Index names that exist only in rejected iterations or in candidates nobody shipped. */
  rejectedIndexNames: string[];
  /** Identifiers of the audited schema (tables, columns, indexes, constraints). */
  schemaNames: string[];
}

export interface SynthesisFacts {
  status: "verified" | "partial";
  /** Placeholder name → measured value with its unit, e.g. SPEEDUP → "16.2x". */
  values: Record<string, string>;
  /** Context that is not the patch: the lock audit of the migration as written, the reported iteration's gate verdicts, workload caveats. */
  narrative: string;
  /** The reported patch; null only when the loop produced none. */
  patch: PatchFacts | null;
  /** One line per iteration that is NOT the reported patch (rejected attempts). History only. */
  otherIterations: string[];
  /** Deterministic text used when the model is unavailable or breaks the rules. */
  fallback: Synthesis;
}

const SynthesisSchema = z.object({
  executiveSummary: z
    .string()
    .describe("3-4 sentences for a pull-request reviewer: what was wrong, what the patch does, what was proven. Use {{PLACEHOLDERS}} for every number; never type digits."),
  rolloutSteps: z.array(z.string()).describe("3-6 ordered production rollout steps for this patch. Use {{PLACEHOLDERS}} for any number; never type digits."),
});

const PLACEHOLDER = /\{\{\s*([A-Z_]+)\s*\}\}/g;
/**
 * Digits that are names, not measurements: gate / phase / query labels, SHA-256, SQL type
 * modifiers such as NUMERIC(18,2) or VARCHAR(60), and PostgreSQL version names.
 */
const ALLOWED_TOKENS =
  /\b(?:Gate|Phase|Iteration|Step|Q|W)\s?\d{1,2}\b|SHA-256|\block_timeout\s*(?:=\s*['"]?\d{1,3}\s*(?:ms|s)['"]?|\(\s*\d{1,3}\s*(?:ms|s)\s*\))|\b(?:NUMERIC|DECIMAL|VARCHAR|CHAR|CHARACTER VARYING|TIMESTAMP|TIMESTAMPTZ|TIME|BIT|INT|FLOAT)\s?\(\s?\d{1,4}(?:\s?,\s?\d{1,3})?\s?\)|\b(?:INT|FLOAT)[248]\b|\b(?:PostgreSQL|Postgres|PG)\s?\d{1,2}\b/gi;

/** Fills placeholders, or explains why the text is not acceptable. */
export function fillPlaceholders(text: string, values: Record<string, string>): string | { error: string } {
  const unknown = [...text.matchAll(PLACEHOLDER)].map((m) => m[1]).filter((n) => !(n in values));
  if (unknown.length) return { error: `unknown placeholder(s): ${[...new Set(unknown)].join(", ")}` };
  const stripped = text.replace(PLACEHOLDER, " ").replace(ALLOWED_TOKENS, " ");
  const digit = stripped.match(/\d+(?:[.,]\d+)?/);
  if (digit) return { error: `contains a number written by the model ("${digit[0]}")` };
  return text.replace(PLACEHOLDER, (_m, n: string) => values[n]);
}

/* ── The guard against a patch that was never verified ─────────────────────────────────────
 * Text is checked clause by clause. Phrases that deny an index ("creates no index", "leaves out
 * the migration's indexes") are taken out first; what is left must not claim an index the
 * reported patch does not contain. A clause whose subject is the migration as written may say
 * that the migration creates indexes: that is what was wrong, not what the patch does.
 */

const IDX = "ind(?:ex|exes|ices)";
/** Up to n plain words. Punctuation or a conjunction ends the reach of a verb or a negation. */
const reach = (n: number) => `(?:\\s+(?!(?:and|but|then|also|while|plus|yet)\\b)[\\w'’-]+){0,${n}}?`;
const QUALIFIER =
  "(?:new|additional|extra|further|other|more|any|a|an|the|of|single|composite|covering|replacement|secondary|such|schema|ddl|or|and|migration['’]s|its|their|those|these|both|all|two|three|four|five|six)";
const DENIED_VERB = "(?:creat|add|build|built|need|requir|ship|introduc|includ|contain|use|using|rely|relies|keep|kept|run|apply|applies|touch|chang|drop|remov|involv|make|have|has)";
const CREATE_VERB =
  "(?:creat(?:e|es|ed|ing)|add(?:s|ed|ing)?|build(?:s|ing)?|built|rebuil(?:d|ds|t|ding)|introduc(?:e|es|ed|ing)|install(?:s|ed|ing)?|appl(?:y|ies|ied|ying)|deploy(?:s|ed|ing)?)";

/** "no index", "without adding an index", "an index is not needed". */
const NEGATED_INDEX = [
  new RegExp(`\\b(?:no|zero|none|without|neither|nor|instead of|rather than)\\s+(?:${QUALIFIER}\\s+){0,4}${IDX}\\b`, "g"),
  new RegExp(`(?:\\b(?:not|never|without|cannot|instead of|rather than)|n['’]t)\\s+(?:(?!(?:only|merely|simply|solely)\\b)\\w+ly\\s+)?${DENIED_VERB}\\w*${reach(6)}\\s+${IDX}\\b`, "g"),
  new RegExp(`\\b${IDX}\\b${reach(3)}\\s+(?:is|are|was|were|has been|have been|will be|gets|get)\\s+(?:not|never|no longer)\\s+\\w+`, "g"),
];
/** "omits the migration's indexes", "leaves the indexes out", "remove the CREATE INDEX statements". */
const OMITTED_INDEX = [
  new RegExp(`\\b(?:omit|skip|exclud|avoid|remov|delet|drop)\\w*${reach(6)}\\s+${IDX}\\b`, "g"),
  new RegExp(`\\bleav\\w+\\s+out${reach(6)}\\s+${IDX}\\b`, "g"),
  new RegExp(`\\bleav\\w+${reach(6)}\\s+${IDX}\\s+out\\b`, "g"),
];

const strip = (text: string, patterns: RegExp[]) => patterns.reduce((t, re) => t.replace(re, " ~ "), text);

/**
 * How firmly a clause is about the developer's SQL: "strict" names it as such ("the migration as
 * written", "the pull request"), "loose" only says "migration", "none" is not about it.
 */
type Subject = "strict" | "loose" | "none";

interface ClaimRule {
  re: RegExp;
  what: string;
  /** Who may say it without being the patch: nobody, the migration (any mention), or only "the migration as written". */
  migration: Subject;
}

/** Claims that are false when the patch creates no index. */
const INDEX_CLAIMS: ClaimRule[] = [
  {
    re: new RegExp(`\\b(?:replac|consolidat|supersed|substitut|swap|merg|collaps)\\w*\\b[^.;:]*?\\b(?:with|by|into|for)\\s+(?:[\\w'’-]+\\s+){0,5}?${IDX}\\b`, "g"),
    what: "says indexes are replaced by another index",
    migration: "none",
  },
  { re: new RegExp(`\\b${IDX}\\s+(?:that|which)\\s+(?:[\\w'’-]+\\s+){0,2}?(?:replac|supersed|consolidat)\\w*`, "g"), what: "describes a replacement index", migration: "none" },
  {
    // "consolidates the four indexes into one", "replaces the indexes with a single one"
    re: new RegExp(
      `\\b(?:consolidat|merg|collaps|combin)\\w*${reach(5)}\\s+${IDX}\\b|\\breplac\\w*${reach(5)}\\s+${IDX}\\s+(?:with|by)\\s+(?:a\\s+)?(?:single\\s+)?(?:one|single)\\b(?!\\s+(?:rewrite|rewritten|query|statement|pass|scan))`,
      "g"
    ),
    what: "says indexes are consolidated into one",
    migration: "none",
  },
  { re: new RegExp(`\\b(?:keep(?:s|ing)?|kept|retain(?:s|ed|ing)?|preserv(?:e|es|ed|ing))${reach(5)}\\s+${IDX}\\b`, "g"), what: "says the patch keeps an index", migration: "loose" },
  { re: new RegExp(`\\b(?:composite|covering|consolidated|replacement|combined|compound|multi-?column)\\s+${IDX}\\b`, "g"), what: "describes a composite or covering index", migration: "strict" },
  { re: new RegExp(`\\b${CREATE_VERB}${reach(5)}\\s+${IDX}\\b`, "g"), what: "says an index is created or applied", migration: "loose" },
  { re: new RegExp(`\\b${IDX}\\s+(?:builds?|changes?|creation|rollout|ddl)\\b|\\bnew\\s+${IDX}\\b`, "g"), what: "refers to index changes", migration: "loose" },
  {
    re: new RegExp(
      `\\b${IDX}\\b${reach(3)}\\s+(?:is|are|was|were|gets|get|has been|have been|will be|must be|should be|can be)\\s+(?:then\\s+|first\\s+|now\\s+)?(?:created|added|built|rebuilt|introduced|applied|installed|deployed|valid|ready)\\b`,
      "g"
    ),
    what: "says an index is created",
    migration: "loose",
  },
];
const COMPOSITE_CLAIM = new RegExp(`\\b(?:composite|compound|multi-?column)\\s+${IDX}\\b`, "g");
const REMOVES_INDEX = new RegExp(`\\b(?:drop|remov|delet)\\w*${reach(5)}\\s+${IDX}\\b`, "g");
/** "…from the migration": taking a statement out of a script, not running DROP INDEX. */
const FROM_SCRIPT = /^(?:\s+[\w'’-]+){0,8}?\s+(?:from|out of)\s+the\s+(?:migration|pull request|pr|patch|script|file)\b/;
const OMISSION_WORD =
  /\b(?:no|not|never|without|unused|instead|rather|out of)\b|\b(?:omit|skip|exclud|avoid|drop|remov|delet|leav|left|replac|supersed|discard|unneeded|unnecessary|redundant)\w*|n['’]t\b/;

/** Words that make the patch the subject. A table rewrite is a lock hazard, not the patch's query rewrite. */
const PATCH_SUBJECT =
  /\b(?:patch|patched|fix|fixes|fixed|optimi[sz]er|optimi[sz]eragent|schemapilot|rollout|iterations?|verified|we|step|(?:new|final|updated|revised|resulting|safe|safer|corrected|optimi[sz]ed)\s+migration)\b|(?<!\btable\s)\brewrit(?:e|es|ten|ing)\b(?!\s+(?:of\s+)?(?:the\s+|every\s+|all\s+|each\s+)?(?:table|rows?)\b)/g;
const MIGRATION_STRICT = /\bas written\b|\b(?:original|proposed|unpatched)\s+migration\b|\bpull request\b|\bpr\b/g;
const MIGRATION_LOOSE = /\bmigration\b|\bas written\b|\bpull request\b|\bpr\b/g;
/** A clause that points back at the previous one's subject. */
const BACK_REFERENCE = /^\s*(?:it|they|these|those|both)\b/;

function lastBefore(re: RegExp, text: string, pos: number): number {
  let last = -1;
  for (const m of text.matchAll(re)) {
    if (m.index >= pos) break;
    last = m.index;
  }
  return last;
}

/** Is the claim at `pos` made about the migration as written rather than about the patch? */
function aboutMigration(clause: string, pos: number, level: Subject, carried: Subject): boolean {
  if (level === "none" || lastBefore(PATCH_SUBJECT, clause, pos) >= 0) return false;
  if (lastBefore(level === "strict" ? MIGRATION_STRICT : MIGRATION_LOOSE, clause, pos) >= 0) return true;
  // No subject of its own ("It also adds four indexes."): the previous clause's subject stands.
  if (lastBefore(MIGRATION_LOOSE, clause, pos) >= 0 || !BACK_REFERENCE.test(clause)) return false;
  return carried === "strict" || (carried === "loose" && level === "loose");
}

/** The subject a clause leaves behind for a following "it". */
function subjectAfter(clause: string, carried: Subject): Subject {
  const patch = lastBefore(PATCH_SUBJECT, clause, clause.length);
  const strict = lastBefore(MIGRATION_STRICT, clause, clause.length);
  const loose = lastBefore(MIGRATION_LOOSE, clause, clause.length);
  if (patch < 0 && loose < 0) return carried;
  if (patch > loose) return "none";
  return strict >= 0 ? "strict" : "loose";
}

const wholeName = (name: string) => new RegExp(`(?<![A-Za-z0-9_])${name.replace(/[^A-Za-z0-9_]/g, "\\$&")}(?![A-Za-z0-9_])`, "i");
const quote = (s: string) => `"${s.trim().slice(0, 70)}"`;
/** Lower-case identifiers shaped like an index name (lock rules such as INDEX_NOT_CONCURRENT are upper-case). */
const INDEX_LIKE = /\b(?:idx|ix|index)_[a-z0-9_]+\b|\b[a-z0-9_]+_(?:idx|index|ix)\b/g;

/**
 * Why a summary or a rollout step does not describe the reported patch, or null when it does.
 * Deterministic: the same text and the same patch always give the same verdict.
 */
export function patchClaimError(text: string, patch: PatchFacts, kind: "summary" | "rollout"): string | null {
  const created = new Set(patch.createdIndexes.map((i) => i.name.toLowerCase()));
  const omitted = patch.omittedIndexes.map((i) => i.name);

  // Names first: an index of a rejected iteration, or one that exists nowhere, is not in the patch.
  for (const name of patch.rejectedIndexNames) {
    if (!created.has(name.toLowerCase()) && wholeName(name).test(text)) return `names index ${name}, which is not in the final patch`;
  }
  const known = new Set([...created, ...omitted, ...patch.droppedExistingIndexes, ...patch.schemaNames].map((n) => n.toLowerCase()));
  for (const m of text.matchAll(INDEX_LIKE)) {
    // pg_index, pg_stat_user_indexes: system catalogs a rollout step may point at.
    if (!m[0].startsWith("pg_") && !known.has(m[0])) return `names index ${m[0]}, which is not in the final patch`;
  }

  const noIndex = patch.createdIndexes.length === 0;
  const anyComposite = patch.createdIndexes.some((i) => i.composite);
  const dropsIndex = [...patch.expand, ...patch.contract, ...patch.rollback].some((s) => /^drop\s+index\b/i.test(s));
  // "Drop the unused indexes" is a step nobody can run when the patch has no DROP INDEX. The
  // summary may still say the patch drops the migration's indexes (from the migration).
  const removalIsFalse = !dropsIndex && noIndex && (kind === "rollout" || omitted.length === 0);

  let carried: Subject = "none";
  const clauses = text
    .toLowerCase()
    .replace(/[`"*]/g, "")
    .split(/(?<=[.!?;:])\s+|\s+[—–]\s+/);
  for (const clause of clauses) {
    for (const name of omitted) {
      const at = clause.search(wholeName(name));
      if (at >= 0 && !OMISSION_WORD.test(clause) && !aboutMigration(clause, at, "loose", carried)) {
        return `presents ${name} as part of the patch, but the final patch does not create it (${quote(clause)})`;
      }
    }
    const affirmed = strip(clause, NEGATED_INDEX);
    if (removalIsFalse) {
      for (const m of affirmed.matchAll(REMOVES_INDEX)) {
        if (!FROM_SCRIPT.test(affirmed.slice(m.index + m[0].length))) return `tells the reader to drop an index, but the final patch has no DROP INDEX (${quote(m[0])})`;
      }
    }
    const claims = strip(affirmed, OMITTED_INDEX);
    if (noIndex) {
      for (const rule of INDEX_CLAIMS) {
        for (const m of claims.matchAll(rule.re)) {
          if (!aboutMigration(claims, m.index, rule.migration, carried)) return `${rule.what} (${quote(m[0])}), but the final patch creates no index`;
        }
      }
    } else if (!anyComposite) {
      for (const m of claims.matchAll(COMPOSITE_CLAIM)) {
        if (!aboutMigration(claims, m.index, "strict", carried)) return `describes a composite index (${quote(m[0])}), but no index in the final patch has more than one column`;
      }
    }
    carried = subjectAfter(clause, carried);
  }
  return null;
}

const brief = (s: string, max = 200) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/** The reported patch as the model sees it: its statements, and what it does and does not contain. */
function patchBrief(p: PatchFacts): string {
  const script = (label: string, stmts: string[]) =>
    stmts.length
      ? `${label}:\n${stmts
          .slice(0, 16)
          .map((s) => `  - ${brief(s)}`)
          .join("\n")}${stmts.length > 16 ? "\n  - (more statements of the same script follow)" : ""}`
      : `${label}: no statements`;
  const none = "NONE";
  return [
    p.expand.length + p.contract.length === 0
      ? `This patch has NO DDL: ${p.rewrittenQueries.length ? "it is a query rewrite only. " : ""}Nothing is created, altered or dropped in the database.`
      : "",
    script("Expand script", p.expand),
    script("Contract script", p.contract),
    script("Rollback script", p.rollback),
    `Indexes this patch creates: ${p.createdIndexes.map((i) => `${i.name} on ${i.table}${i.composite ? " (more than one column)" : " (single column)"}${i.origin === "migration" ? ", kept from the migration as written" : ""}`).join("; ") || none}`,
    `Existing indexes this patch drops with DROP INDEX: ${p.droppedExistingIndexes.join(", ") || none}`,
    `Indexes of the migration as written that this patch leaves out (never created, so there is nothing to drop): ${p.omittedIndexes.map((i) => `${i.name} (${brief(i.reason, 240)})`).join("; ") || none}`,
    `Queries this patch rewrites (they ship with the application): ${p.rewrittenQueries.map((q) => `${q.queryId} (${brief(q.note, 240)})`).join("; ") || none}`,
  ]
    .filter(Boolean)
    .join("\n");
}

export async function runSynthesizer(ctx: LlmContext, facts: SynthesisFacts): Promise<AgentRun<Synthesis>> {
  const names = Object.keys(facts.values);
  const patch = facts.patch;
  return agentCall(
    ctx,
    {
      role: "synthesizer",
      tier: "fast",
      schema: SynthesisSchema,
      name: "ProofSummary",
      description: "Executive summary and rollout plan for a verified (or partially verified) migration patch.",
      instructions:
        "You are SynthesisAgent inside SchemaPilot, writing for engineers reviewing a pull request. Every number was measured by deterministic gates; you must not write any digit yourself. " +
        `Insert measured values only through these placeholders, written exactly as {{NAME}}: ${names.join(", ")}. ` +
        "Describe only the patch listed under 'The patch you are describing': its statement list is authoritative, whatever a strategy label says. " +
        "The other iterations were rejected and are history: you may say that attempts were rejected and by which gate, but never present their indexes or their strategy as what the patch does, and never name their indexes. " +
        "If the patch creates no index, do not say that an index is created, added, built, kept, applied or replaced by another index, and write no rollout step about index builds or about dropping indexes. " +
        "An index the patch leaves out was never created: say the patch omits it or does not create it. Call the developer's SQL 'the migration as written'. " +
        (facts.status === "verified"
          ? "The patch passed all three gates: be precise and confident, no marketing language."
          : "The patch did NOT pass every gate: say plainly which gate failed and that it should not be merged as is."),
      prompt: [
        `## Status: ${facts.status.toUpperCase()}`,
        patch ? `## The patch you are describing (iteration ${patch.iteration}) — the ONLY patch\n${patchBrief(patch)}` : "## No patch was produced",
        `## Context\n${facts.narrative}`,
        facts.otherIterations.length
          ? `## Other iterations — REJECTED by the gates. History only: nothing below is part of the patch\n${facts.otherIterations.join("\n")}`
          : "",
        `## Placeholder values (for your understanding only — write the placeholder, not the value)\n${names.map((n) => `{{${n}}} = ${facts.values[n]}`).join("\n")}`,
      ]
        .filter(Boolean)
        .join("\n"),
      maxOutputTokens: 1500,
    },
    (out) => {
      const summary = fillPlaceholders(oneLine(out.executiveSummary, 1200), facts.values);
      if (typeof summary !== "string") return `executive summary ${summary.error}`;
      const claim = patch ? patchClaimError(summary, patch, "summary") : null;
      if (claim) return `executive summary ${claim}`;
      const steps: string[] = [];
      for (const s of out.rolloutSteps.slice(0, 6)) {
        const filled = fillPlaceholders(oneLine(s, 320), facts.values);
        if (typeof filled !== "string") return `rollout step ${filled.error}`;
        const stepClaim = patch ? patchClaimError(filled, patch, "rollout") : null;
        if (stepClaim) return `rollout step ${stepClaim}`;
        if (filled) steps.push(filled);
      }
      if (summary.length < 40 || steps.length < 2) return "too short";
      return { executiveSummary: summary, rolloutSteps: steps };
    },
    () => facts.fallback
  );
}
