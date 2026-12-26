import type { ColumnInfo, ConstraintInfo } from "./introspect";

/**
 * The access check rebuilds a Supabase project in a throwaway PostgreSQL, fills it with two
 * unrelated customers, and then really tries to reach the first customer's rows as somebody else.
 */

/** Who is knocking. `server` is the project's own backend (service_role). */
export type Actor = "visitor" | "stranger" | "teammate" | "owner" | "server";
export type Op = "read" | "change" | "delete" | "add";
export const OPS: readonly Op[] = ["read", "change", "delete", "add"];

/**
 * allowed: the database let it happen. blocked: it refused or returned nothing.
 * broken: the rule itself crashed (for example infinite recursion), so nobody gets through.
 */
export type Outcome = "allowed" | "blocked" | "broken";

export interface ProjectFile {
  path: string;
  sql: string;
}

export interface PolicyInfo {
  name: string;
  command: "ALL" | "SELECT" | "INSERT" | "UPDATE" | "DELETE";
  /** Role names; "public" means every role, visitors included. */
  roles: string[];
  permissive: boolean;
  using: string | null;
  check: string | null;
  /** Bodies of the project's own functions that the rule calls. */
  consults?: string;
}

export interface RoleGrants {
  select: string[];
  insert: string[];
  update: string[];
  delete: boolean;
}

/** How a row leads back to the person it belongs to. */
export type OwnerPath =
  | { kind: "direct"; column: string }
  | { kind: "member"; column: string; memberTable: string; memberColumn: string; memberUser: string }
  | { kind: "via"; column: string; parent: string; parentColumn: string; path: OwnerPath };

export interface Relation {
  kind: "table" | "view";
  name: string;
  /** Quoted and schema-qualified: public."orders". */
  qualified: string;
  columns: ColumnInfo[];
  constraints: ConstraintInfo[];
  primaryKey: string[];
  rls: boolean;
  policies: PolicyInfo[];
  grants: Record<"anon" | "authenticated", RoleGrants>;
  /** Views only: runs with the caller's rights instead of its creator's. */
  securityInvoker?: boolean;
  /** Explicit privileges, as stored: needed to put them back exactly. */
  acl: { role: string; privilege: string; column: string | null }[];
  viewDef?: string;
  owner?: OwnerPath;
  /** Every column that holds a user's id. */
  userColumns: string[];
  /** Columns with a unique constraint or index. */
  uniqueColumns: string[];
  /** Operations with a BEFORE trigger, which may rewrite the row or refuse it ahead of the rules. */
  beforeTriggers: Op[];
}

export interface FunctionParam {
  name: string;
  type: string;
  base: string;
  category: string;
  hasDefault: boolean;
  enumLabels?: string[];
}

/** A function in the public schema, which the API offers as `rpc('name')`. */
export interface FunctionInfo {
  name: string;
  /** How reports and fixes refer to it: `add_credits()`, with the types when the name is used twice. */
  label: string;
  /** Quoted, schema-qualified and with its parameter types, as ALTER FUNCTION wants it. */
  signature: string;
  params: FunctionParam[];
  returns: string;
  /** Runs with its creator's rights, past every access rule. */
  definer: boolean;
  volatile: boolean;
  body: string;
  /** Bodies of the project's own functions it calls. */
  consults: string;
  callers: Record<"anon" | "authenticated" | "service_role", boolean>;
  /** Explicit and default privileges, needed to put them back. */
  acl: string[];
}

export interface AccessCatalog {
  relations: Relation[];
  functions: FunctionInfo[];
  /** Tables that say who belongs to which team, organisation or room. */
  memberTables: string[];
  /** Tables whose rows make somebody an administrator or a member of staff. */
  powerTables: string[];
  /** Bodies of the project's functions and rules, one each, to see what a role column is used for. */
  logic: string[];
}

export type IntentClass = "personal" | "shared" | "public" | "inbox" | "internal";

/** What a table is for, and therefore who should be able to reach it. */
export interface TableIntent {
  table: string;
  class: IntentClass;
  /** Columns nobody but the owner should see, even when the table itself is public. */
  sensitive: string[];
  reason: string;
  /** The developer lets people without an account send rows in. */
  acceptsFromAnyone?: boolean;
  /** False when the evidence points both ways: reported as a question, not as a leak. */
  sure: boolean;
  /** The answer that would settle it. */
  question?: Question;
}

/** signup: can anybody create an account? purpose: is this meant to be public? */
export type Question = "signup" | "purpose";

/** The developer about an open door: a mistake to close, or open on purpose. */
export type Answer = "close" | "keep";
/** Keyed by finding id, for example "notes:leak". */
export type Answers = Readonly<Record<string, Answer>>;

/** What is known besides the database when open doors are judged. */
export interface Judging {
  /**
   * Tables whose access rules could not be rebuilt completely: what was seen there may be the
   * sandbox's doing, so it is never reported as certain.
   */
  uncertain?: ReadonlySet<string>;
  /** The answer to "can anybody create an account?". Unknown when absent. */
  openSignup?: boolean;
  answers?: Answers;
}

export interface Probe {
  id: string;
  actor: Actor;
  op: Op;
  table: string;
  /** default: the row as the app creates it. published: the same row after its owner made it public. */
  state: "default" | "published";
  /** Set for the self-promotion probe: the column the actor tries to raise on their own row. */
  promote?: string;
  /** Set when a stranger tries to add themselves to the owner's team. */
  join?: boolean;
  /** Counted as the superuser before and after the attempt: did it really have the effect? */
  check?: string;
  /** The row it is about, as something to select from, to ask each rule on its own about it. */
  subject?: string;
  sql: string;
  /** The same request written the way a person would, for the report. */
  shown: string;
}

export interface ProbeResult extends Probe {
  outcome: Outcome;
  rows: number;
  /** PostgreSQL's own words when it refused. */
  error?: string;
  /** The rows a read returned (synthetic data). */
  sample?: Record<string, unknown>[];
  /** Names of the rules that let a visitor or a stranger through. */
  through?: string[];
}

/** A rule that crashes instead of answering, so nobody can use the tables behind it. */
export interface BrokenRule {
  error: string;
  tables: string[];
}

export type Severity = "critical" | "high" | "medium";

/** What a stranger achieved by calling a function: read, gain something, change what is not theirs, or act in another name. */
export type FunctionFindingKind = "function_leak" | "function_promotion" | "function_tamper" | "function_forge";

export interface Finding {
  id: string;
  /** The table or view it is about, or the label of a function. */
  table: string;
  severity: Severity;
  kind: "leak" | "tamper" | "forge" | "join" | "column_leak" | "self_promotion" | "view_bypass" | FunctionFindingKind;
  /** One plain sentence a non-engineer understands. */
  title: string;
  /** Why the database allows it. */
  cause: string;
  /** Probe ids that prove it. */
  probes: string[];
  actors: Actor[];
  ops: Op[];
  columns: string[];
  /** Policies that let the probes through. */
  policies: string[];
  evidence?: Record<string, unknown>;
  /** False: a question for the developer rather than a proven leak. */
  sure: boolean;
  question?: Question;
}

/** The break-in behind a finding, and the database's answer before and after the fix. */
export interface BreakIn {
  /** teammate: an ordinary member who gives themselves more say in the team. */
  actor: "visitor" | "stranger" | "teammate";
  op: Op;
  sql: string;
  before: { rows: number; row: Record<string, unknown> | null };
  /** Null while nothing fixes it. `refused` carries PostgreSQL's words when it raised an error. */
  after: { rows: number; refused: string | null } | null;
}

export interface TableFix {
  table: string;
  statements: string[];
  /** What changes, in one sentence. */
  summary: string;
  author: "llm" | "rules";
  model: string;
}

export interface GateResult {
  gate: "closed" | "still_works" | "safe_to_ship";
  passed: boolean;
  checked: number;
  reason: string;
  failures: string[];
}
