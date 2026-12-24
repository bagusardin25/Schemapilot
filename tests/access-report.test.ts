import assert from "node:assert/strict";
import { test } from "node:test";
import { answersFrom, cellOf, headlineOf, openQuestions, rerunHref, settledQuestions, sortTables, type CheckReport } from "../src/lib/checks";
import { SAMPLES } from "../src/lib/samples";
import { RECORDED } from "../src/lib/samples/recorded";
import { POST } from "../src/app/api/checks/route";

const table = (r: CheckReport, name: string) => r.tables.find((t) => t.table === name)!;
const clinic = RECORDED["clinic-bookings"];
const shop = RECORDED["online-shop"];
const team = RECORDED["team-invoices"];

test("every sample has a recording in which all gates pass and every proven way in is closed", () => {
  for (const s of SAMPLES) {
    const r = RECORDED[s.id as keyof typeof RECORDED];
    assert.ok(r, s.id);
    assert.equal(r.id, s.id);
    assert.equal(r.status, "fixed", s.id);
    assert.deepEqual(r.gates.map((g) => [g.gate, g.passed]), [["closed", true], ["still_works", true], ["safe_to_ship", true]], s.id);
    const proven = r.findings.filter((f) => f.sure);
    assert.ok(proven.length > 0 && proven.every((f) => f.fixed && f.breakIn && f.breakIn.before.rows > 0 && f.breakIn.after?.rows === 0), s.id);
    assert.ok(r.migration && r.rollback && r.activity.length, s.id);
  }
});

test("a leaking table reads Anyone before and Owner only after", () => {
  const t = table(clinic, "medical_records");
  assert.deepEqual(cellOf(t, "read", "before", clinic.findings), { label: "Anyone", verdict: "bad" });
  assert.deepEqual(cellOf(t, "read", "after", clinic.findings), { label: "Owner only", verdict: "fine" });
  // What was meant to be public stays public and is never painted red.
  const doctors = table(clinic, "doctors");
  for (const when of ["before", "after"] as const) assert.deepEqual(cellOf(doctors, "read", when, clinic.findings), { label: "Anyone", verdict: "fine" });
});

test("a repaired view shows people their own rows, and self-promotion has its own label", () => {
  const view = table(shop, "order_overview");
  assert.equal(cellOf(view, "read", "before", shop.findings)?.verdict, "bad");
  assert.deepEqual(cellOf(view, "read", "after", shop.findings), { label: "Own rows", verdict: "fine" });
  assert.equal(cellOf(view, "add", "before", shop.findings), null);
  const profiles = table(shop, "profiles");
  assert.deepEqual(cellOf(profiles, "change", "before", shop.findings), { label: "Own role", verdict: "bad" });
  assert.deepEqual(cellOf(profiles, "change", "after", shop.findings), { label: "Owner only", verdict: "fine" });
});

test("what the fix settles on the way is asked again only where the app may have used it", () => {
  const open = openQuestions(team).map((f) => f.table);
  assert.ok(open.includes("clients"));
  assert.ok(!open.includes("bank_accounts"));
  assert.ok(team.findings.some((f) => f.table === "bank_accounts" && !f.sure && f.fixed));
  assert.deepEqual(settledQuestions(team), []);
  const shop = { ...team, tables: team.tables.map((t) => (t.table === "bank_accounts" ? { ...t, class: "public" as const } : t)) };
  assert.deepEqual(settledQuestions(shop).map((f) => f.table), ["bank_accounts"]);
  assert.equal(cellOf(table(team, "clients"), "read", "after", team.findings)?.verdict, "ask");
});

test("problem tables come first and the headline counts them", () => {
  const order = sortTables(shop).map((t) => t.table);
  assert.deepEqual(order.slice(0, 2).sort(), ["order_overview", "profiles"]);
  assert.match(headlineOf(shop).title, /^2 ways in, all closed/);
  assert.match(headlineOf(shop).text, /^One of them works without an account\./);
  assert.match(headlineOf(clinic).text, /^None of them even needs an account\./);
  assert.equal(headlineOf({ ...shop, status: "clean", findings: [] }).tone, "ok");
  assert.equal(headlineOf({ ...shop, status: "not_fixed" }).tone, "bad");
  assert.match(headlineOf({ ...shop, status: "clean", findings: [], accepted: [{ id: "a:leak", title: "" }] }).text, /except what you left open on purpose/);
});

test("a report links back to its own input, and pasted SQL cannot be loaded again", () => {
  assert.equal(rerunHref(shop), "/check?sample=online-shop&autorun=1");
  assert.equal(rerunHref(shop, { signup: "open" }), "/check?sample=online-shop&signup=open&autorun=1");
  assert.equal(rerunHref({ ...shop, source: { kind: "repo", repo: "a/b", sha: "0", folder: "supabase/migrations", files: 1, warnings: [] } }), "/check?repo=https%3A%2F%2Fgithub.com%2Fa%2Fb&autorun=1");
  assert.equal(rerunHref({ ...shop, source: { kind: "paste", files: 1 } }), null);
  // Answers name open tables, so they stay behind the #, where no server sees them.
  const link = rerunHref(shop, { answers: { "notes:leak": "close", "teams:join": "keep" } })!;
  assert.doesNotMatch(link.split("#")[0], /notes|teams/);
  assert.deepEqual(answersFrom(`#${link.split("#")[1]}`), { "notes:leak": "close", "teams:join": "keep" });
  assert.deepEqual(answersFrom("#faq"), {});
  assert.deepEqual(answersFrom("#notes%3Aleak=drop&x=close"), {});
});

test("POST /api/checks refuses bad input before any sandbox starts", async () => {
  const post = (body: unknown) => POST(new Request("http://localhost/api/checks", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
  const code = async (r: Response) => ((await r.json()) as { error: { code: string } }).error.code;
  const cases: [unknown, number, string][] = [
    [{}, 400, "invalid_request"],
    [{ repo: "https://github.com/a/b", sample: "online-shop" }, 400, "invalid_request"],
    [{ sql: "   " }, 400, "invalid_request"],
    [{ repo: "https://gitlab.com/a/b" }, 400, "invalid_repo_url"],
    [{ sample: "nope" }, 404, "unknown_sample"],
    [{ sql: "x".repeat(1_000_001) }, 413, "input_too_large"],
    [{ sample: "online-shop", signup: "maybe" }, 400, "invalid_request"],
    [{ sample: "online-shop", answers: { "orders:leak": "whatever" } }, 400, "invalid_request"],
  ];
  for (const [body, status, want] of cases) {
    const res = await post(body);
    assert.equal(res.status, status, want);
    assert.equal(await code(res), want);
  }
});
