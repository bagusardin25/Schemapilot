import type { Population } from "./populate";
import type { AccessCatalog, Actor, Answers, IntentClass, Op, PolicyInfo, Relation, TableIntent } from "./types";

/**
 * What each table is for. The database can prove who gets in, but not who should: that has to
 * be read from names, columns, ownership and what the developer's own rules say. This is the
 * rule-based reading; the Cartographer agent refines it when a model is available.
 */

const CREDENTIAL = /pass(?:word|wd|code)|secret|(?:access|refresh|auth|api|session|reset|invite|verification|device|push|fcm|bot)_?token|^token$|api_?key|private_?key|otp|pin_?(?:code|hash)|webhook_?url/i;
const CONTACT = /e_?mail|phone|mobile|whatsapp|(?:street|home|billing|shipping|postal|delivery)_?(?:address|line)|^address(?:_line)?_?\d?$|post_?code|zip_?code/i;
const IDENTITY = /birth|^dob$|ssn|social_security|passport|national_id|id_?number|tax_?(?:id|number)|driver_?licen[cs]e|gender|ethnicity|religion/i;
const MONEY = /iban|account_?number|routing|card_?(?:number|last|brand|exp)|cvv|salary|income|stripe_(?!price|product)|paypal|payment_?(?:intent|id|method_id)|bank/i;
const HEALTH = /diagnos|medical|health|symptom|prescription|allerg|medication|blood_?type|mental/i;
const WHEREABOUTS = /ip_?addr|^ip$|last_?ip|latitude|longitude|geo_?location|current_location/i;

/** Why a column is nobody else's business, or null when it is ordinary content. */
export function sensitivity(column: string): string | null {
  if (CREDENTIAL.test(column)) return "credentials";
  if (CONTACT.test(column)) return "contact details";
  if (IDENTITY.test(column)) return "identity details";
  if (MONEY.test(column)) return "payment details";
  if (HEALTH.test(column)) return "health details";
  if (WHEREABOUTS.test(column)) return "location";
  return null;
}

const PRIVATE_TABLE = /order|payment|invoice|transaction|purchase|subscription|message|chat|conversation|(?:^|_)notes?(?:$|_)|journal|diary|medical|health|patient|address|card|notification|session|token|secret|credential|api_?key|audit|customer|client|booking|appointment|reservation|cart|document|expense|budget|goal|habit|task|todo|wallet|payout|ledger|salary|consult|prescription|private|preference/i;
/** Lists of what there is to choose from: plans on a pricing page, kinds of booking. */
const CATALOGUE = /(?:^|_)(?:plans?|tiers?|types?|categor(?:y|ies)|status(?:es)?|templates?|options?)$/i;
const PUBLIC_TABLE = /product|categor|post|article|blog|faq|(?:^|_)tags?(?:$|_)|pricing|event|course|lesson|recipe|menu|countr|cit(?:y|ies)|language|feature|review|testimonial|gallery|banner|page|service|location|store|template|badge|achievement|leaderboard|like|follow|comment|rating|brand|collection|variant|faq|public|listing|property|vehicle|movie|song|game|quiz|question|skill|partner|sponsor|announcement|news/i;
const INBOX_TABLE = /contact(?:_|$)|contact_?(?:form|message|request|submission)|waitlist|newsletter|subscriber|feedback|inquir|enquir|(?:^|_)leads?(?:$|_)|signup|sign_up|application|rsvp|request_demo|demo_request|support_request|submission/i;
const INTERNAL_TABLE = /(?:^|_)logs?(?:$|_)|audit|secret|api_?key|credential|webhook|(?:^|_)jobs?(?:$|_)|queue|cache|migration|rate_?limit|cron|sync_|_sync|admin|internal|system_/i;

/** Nobody shows these to the world, so a rule that opens them needs to say that it means to. */
const NEVER_PUBLIC = /order|payment|invoice|transaction|medical|health|patient|diary|journal|(?:^|_)notes?(?:$|_)|prescription|salary|payout|wallet|session/i;

const SERVER_NAME = /service.?role|(?:^|[^a-z])admins?(?![a-z])|system|back.?end|internal|\bserver\b|edge.?function|super.?user/i;
const OPEN_NAME = /every\s?one|any\s?(?:one|body)|public|visitor|viewable by|all users|anonymous|world|guest/i;

const always = (expr: string | null) => expr !== null && /^\(*\s*true\s*\)*$/i.test(expr);
const signedIn = (expr: string | null) => expr !== null && /^\(*\s*(?:\(*\s*(?:SELECT\s+)?auth\.role\(\)(?:\s+AS\s+\w+)?\s*\)*\s*=\s*'authenticated'(?:::text)?|\(*\s*(?:SELECT\s+)?auth\.uid\(\)(?:\s+AS\s+\w+)?\s*\)*\s+IS\s+NOT\s+NULL)\s*\)*$/i.test(expr);

export const appliesTo = (p: PolicyInfo, actor: Actor) => p.roles.includes("public") || p.roles.includes(actor === "visitor" ? "anon" : actor === "server" ? "service_role" : "authenticated");
const COMMAND: Record<Op, PolicyInfo["command"]> = { read: "SELECT", change: "UPDATE", delete: "DELETE", add: "INSERT" };
export const covers = (p: PolicyInfo, op: Op) => p.command === "ALL" || p.command === COMMAND[op];

/** A rule whose name says "for the server" while it admits everybody: the classic copy-paste leak. */
export function misnamedServerRule(p: PolicyInfo): boolean {
  if (!p.permissive || p.roles.every((r) => r === "service_role" || r === "postgres")) return false;
  const open = always(p.using) || (p.using === null && always(p.check));
  return open && SERVER_NAME.test(p.name) && !OPEN_NAME.test(p.name);
}

/** A rule that hands an operation to every account, by design or not. */
export const accountWide = (p: PolicyInfo, op: Op): boolean => {
  const expr = op === "add" ? (p.check ?? p.using) : p.using;
  return p.permissive && covers(p, op) && appliesTo(p, "stranger") && (always(expr) || signedIn(expr));
};

/**
 * A rule that looks only at the caller, never at the row: is_member(), "is on the staff list".
 * Whoever passes reaches every row, and whether a stranger can pass depends on who gets in.
 * Asking for a team without saying which one is not such a rule but a mistake: every customer has one.
 */
export function callerOnly(p: PolicyInfo, op: Op, r: Relation): boolean {
  const expr = op === "add" ? (p.check ?? p.using) : p.using;
  if (expr === null) return false;
  // "My own row, or I am on the staff": for somebody else's row only the second half counts.
  const mine = String.raw`\(*"?\w+"?\s*=\s*\(*\s*(?:SELECT\s+)?auth\.uid\(\)(?:\s+AS\s+\w+)?\s*\)*`;
  const rest = expr.replace(new RegExp(`^\\(*${mine}\\s+OR\\s+|\\s+OR\\s+${mine}$`, "i"), "");
  return !always(rest) && !signedIn(rest) && /auth\.|current_user|request\.jwt/i.test(`${rest} ${p.consults ?? ""}`) && !namesRow(rest, r);
}

/** Does a condition look at the row itself? */
function namesRow(expr: string, r: Relation): boolean {
  const esc = (s: string) => s.replace(/[$]/g, "\\$&");
  // "tm.team_id = tm.team_id" where "projects.team_id" was meant: the row's own column is only named on the other table.
  if (r.columns.some((c) => /_id$/i.test(c.name) && new RegExp(`(?<!\\w)(?!${esc(r.name)}\\.)\\w+\\.${esc(c.name)}(?!\\w)`, "i").test(expr))) return true;
  return r.columns.some((c) => new RegExp(`(?<![\\w.'])"?${esc(c.name)}"?(?![\\w(.'])|(?<!\\w)"?${esc(r.name)}"?\\."?${esc(c.name)}"?(?!\\w)`, "i").test(expr));
}

/** Do the project's own rules tell administrators from other accounts? */
export const knowsAdmins = (cat: AccessCatalog): boolean => cat.powerTables.length > 0 || cat.logic.some((body) => /admin|\bstaff\b/i.test(body));

/** A condition that never asks who is calling: it filters rows, not people. */
const callerBlind = (expr: string | null) => expr !== null && !/auth\.|current_|\bSELECT\b|\bEXISTS\b/i.test(expr) && ![...expr.matchAll(/([a-z_][\w$]*)\s*\(/gi)].some((m) => !/^(?:now|and|or|not|in|any|coalesce|lower|upper|date_trunc|array|is|null|timezone)$/i.test(m[1]));

/** Whom a read rule lets in whoever the row belongs to: everybody, or everybody with an account. */
function openTo(p: PolicyInfo, publishes: boolean): "everyone" | "signed_in" | null {
  if (!p.permissive || !covers(p, "read") || misnamedServerRule(p)) return null;
  if (always(p.using) || (!publishes && callerBlind(p.using))) return appliesTo(p, "visitor") ? "everyone" : appliesTo(p, "stranger") ? "signed_in" : null;
  return signedIn(p.using) && appliesTo(p, "stranger") ? "signed_in" : null;
}

const VISIBILITY = /(?:^|[^a-z])(?:is_?)?(?:private|public|publish\w*|unpublished|visib\w*|hidden|unlisted|shared)(?![a-z])/i;

/**
 * A rule that weighs whether a row, or what it hangs on, was made public. Whom it lets in, it
 * lets in knowingly. A name alone is not enough where the rows are private by nature.
 */
export const weighsVisibility = (p: PolicyInfo, table: string): boolean =>
  p.using !== null && !always(p.using) && !signedIn(p.using) && (VISIBILITY.test(`${p.using} ${p.consults ?? ""}`.replace(/\bpublic\./gi, "")) || ((VISIBILITY.test(p.name) || OPEN_NAME.test(p.name)) && !NEVER_PUBLIC.test(table)));

/** Places and businesses publish their address and phone number; people do not. */
const BUSINESS_TABLE = /place|store|shop|venue|location|branch|clinic|hospital|restaurant|salon|doctor|provider|agenc|partner|vendor|merchant|organi[sz]ation|(?:^|_)orgs?(?:$|_)|compan|business|event|propert|listing|hotel|school|gym|facilit|supplier|brand|sponsor|team|contact_info|settings/i;

/** Columns of a public table that still belong to somebody alone. */
export function privateColumns(r: Relation, sensitive: string[]): string[] {
  const business = BUSINESS_TABLE.test(r.name);
  return sensitive.filter((c) => {
    const why = sensitivity(c);
    if (why === "credentials") return true;
    // Without a person behind the row these words describe a thing: the gender of a shoe, the bank of a branch.
    if (!r.owner) return false;
    if (why === "payment details" || why === "identity details") return true;
    if (business) return false;
    // Coordinates of a report or a photo describe the thing; on a profile they say where somebody lives.
    return why !== "location" || /profile|user|member|customer|driver|courier/i.test(r.name);
  });
}

/** A rule that lets visitors send rows in, written for that purpose. */
const takesSubmissions = (r: Relation) =>
  r.rls && r.policies.some((p) => p.permissive && (p.command === "INSERT" || p.command === "ALL") && !misnamedServerRule(p) && (p.roles.includes("anon") || (p.roles.includes("public") && p.command === "INSERT" && (always(p.check) || /auth\.uid\(\)[^()]*\)*\s+IS\s+NULL/i.test(p.check ?? "")))));

export interface IntentOptions {
  /** The developer's answer to "can anybody create an account?". Unknown when absent. */
  openSignup?: boolean;
}

export function readIntent(r: Relation, cat: AccessCatalog, pop: Population, opts: IntentOptions = {}): TableIntent {
  const sensitive = r.columns.filter((c) => c.category !== "B" && sensitivity(c.name)).map((c) => c.name);
  const make = (cls: IntentClass, reason: string, sure = true, question?: TableIntent["question"]): TableIntent => ({ table: r.name, class: cls, sensitive, reason, sure, question: sure ? undefined : (question ?? "purpose"), acceptsFromAnyone: takesSubmissions(r) || undefined });

  const everyone = r.policies.find((p) => openTo(p, pop.publishing.has(r.name)) === "everyone");
  const members = r.policies.find((p) => openTo(p, pop.publishing.has(r.name)) === "signed_in");
  const misnamed = r.policies.find(misnamedServerRule);
  const privateName = PRIVATE_TABLE.test(r.name) && !(CATALOGUE.test(r.name) && !r.owner);
  const publicName = PUBLIC_TABLE.test(r.name) && !privateName;
  const team = cat.memberTables.includes(r.name) || r.owner?.kind === "member";
  const owned: IntentClass = team ? "shared" : r.owner ? "personal" : "internal";

  if (everyone) {
    // The developer opened reads on purpose. A private-looking table makes that worth asking about.
    if (privateName && (r.owner || sensitive.length)) {
      const unsaid = Boolean(r.owner) && NEVER_PUBLIC.test(r.name) && !OPEN_NAME.test(everyone.name);
      return make(owned, unsaid ? `The rule "${everyone.name}" opens it to everybody, though every row has an owner and nothing says that is on purpose.` : `The rule "${everyone.name}" opens it, but its name and columns suggest personal data.`, unsaid);
    }
    if (INBOX_TABLE.test(r.name) && !r.owner && sensitive.length) return make("inbox", `The rule "${everyone.name}" opens it, but visitors send their contact details here.`, false);
    return make("public", `The rule "${everyone.name}" opens it for reading on purpose.`);
  }
  if (members) {
    if (!privateName && !sensitive.length) return make("public", `The rule "${members.name}" opens it to everybody with an account.`);
    if (publicName && !privateColumns(r, sensitive).length) return make("public", `The rule "${members.name}" opens it to everybody with an account.`);
    return make(owned, `The rule "${members.name}" lets every account read it. That is only safe when you decide who gets an account.`, opts.openSignup === true, "signup");
  }
  const readRules = r.policies.filter((p) => p.permissive && covers(p, "read"));
  if (!r.rls && readRules.length && !misnamed) {
    return make(owned === "internal" && INBOX_TABLE.test(r.name) ? "inbox" : owned, "Its rules keep strangers out, but Row Level Security was never switched on, so they do nothing.", !readRules.some((p) => weighsVisibility(p, r.name)));
  }
  // "Admins can …" for every account is only harmless where every account is an admin.
  if (misnamed && !appliesTo(misnamed, "visitor") && !knowsAdmins(cat) && (r.owner || sensitive.length || privateName)) {
    return make(owned, `The rule "${misnamed.name}" lets every account in, not only the server or the team. That is only safe when you decide who gets an account.`, opts.openSignup === true, "signup");
  }
  if (cat.powerTables.includes(r.name)) return make("internal", "Lists the people who run the app.", sensitive.length > 0);
  if (team) return make("shared", "Rows belong to a team; only its members should reach them.");
  if (r.owner) {
    if (r.owner.kind === "via" && !privateName && publicName && !sensitive.length) return make("public", "Content attached to other content.", false);
    if (publicName && !sensitive.length && !misnamed && !pop.publishing.has(r.name)) return make(r.rls ? "personal" : "public", "Looks like content people publish, though every row has an owner.", false);
    return make("personal", pop.publishing.has(r.name) ? "Every row has an owner, who can choose to publish it." : "Every row has an owner.", privateName || sensitive.length > 0 || !r.rls || Boolean(misnamed));
  }
  if (INBOX_TABLE.test(r.name)) return make("inbox", "Visitors send it in; only the team should read it.");
  if (misnamed) return make(sensitive.length || privateName ? "internal" : "public", `The rule "${misnamed.name}" says only the server should manage it.`, Boolean(sensitive.length || privateName));
  if (sensitive.some((c) => sensitivity(c) === "credentials")) return make("internal", "Holds credentials.");
  if (INTERNAL_TABLE.test(r.name)) return make("internal", "Bookkeeping for the server.", sensitive.length > 0);
  if (sensitive.length && !publicName && !BUSINESS_TABLE.test(r.name)) return make("internal", "Holds personal details and no rule says who owns them.", privateName);
  return make("public", publicName ? "A catalogue the app shows to everybody." : "No owner and nothing personal in it.", publicName);
}

export function readIntents(cat: AccessCatalog, pop: Population, opts: IntentOptions = {}): TableIntent[] {
  return cat.relations.filter((r) => r.kind === "table").map((r) => readIntent(r, cat, pop, opts));
}

/**
 * "That should not be open" settles what a table is for, whatever a later reading of it says.
 * Doors left open on purpose are taken out where the findings are made.
 */
export function applyAnswers(intents: TableIntent[], cat: AccessCatalog, answers: Answers = {}): TableIntent[] {
  return intents.map((i) => {
    if (answers[`${i.table}:leak`] !== "close") return i;
    const r = cat.relations.find((x) => x.name === i.table);
    const team = cat.memberTables.includes(i.table) || r?.owner?.kind === "member";
    return { ...i, class: i.class !== "public" ? i.class : team ? "shared" : r?.owner ? "personal" : "internal", sure: true, question: undefined };
  });
}

/** Should this caller get through? Undefined when the check does not judge it. */
export function expected(intent: TableIntent, actor: Actor, op: Op, state: "default" | "published"): boolean | undefined {
  if (actor === "server" || actor === "owner") return true;
  if (actor === "teammate") return intent.class === "shared" ? true : undefined;
  if (op === "add" && intent.acceptsFromAnyone) return true;
  switch (intent.class) {
    case "public":
      return op === "read";
    case "inbox":
      return op === "add";
    case "internal":
      return false;
    default:
      return state === "published" && op === "read";
  }
}
