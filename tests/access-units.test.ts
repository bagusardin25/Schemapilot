import "./helpers/deterministic-env";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { MockLanguageModelV4 } from "ai/test";
import { runAccessCheck, EmptyProjectError } from "../src/server/access/check";
import { rebuildProject, roughSplit } from "../src/server/access/rebuild";
import { refuseStatement } from "../src/server/access/repair";
import { parseRepoUrl, pickMigrations } from "../src/server/access/source";
import { createSupabaseSandbox } from "../src/server/access/supabase-shim";
import { createLlmContext, parseRouting, type LlmContext } from "../src/server/llm/providers";

after(() => {
  setTimeout(() => process.exit(process.exitCode ?? 0), 50).unref();
});

test("a fix may only touch access rules of the tables it is about", async () => {
  const tables = new Set(["orders"]);
  const ok = [
    "ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY",
    'CREATE POLICY "own" ON public.orders FOR SELECT TO authenticated USING ((SELECT auth.uid()) = user_id)',
    'DROP POLICY "open" ON public.orders',
    "REVOKE SELECT ON public.orders FROM anon, authenticated",
    "GRANT SELECT (id) ON public.orders TO anon",
  ];
  for (const s of ok) assert.equal(await refuseStatement(s, tables), null, s);
  const bad = [
    "DROP TABLE public.orders",
    "DELETE FROM public.orders",
    "ALTER TABLE public.orders DISABLE ROW LEVEL SECURITY",
    "ALTER TABLE public.orders DROP COLUMN email",
    'CREATE POLICY "x" ON public.payments FOR SELECT USING (true)',
    "GRANT ALL ON public.orders TO PUBLIC",
    "GRANT service_role TO anon",
    "CREATE FUNCTION f() RETURNS int LANGUAGE sql SECURITY DEFINER AS 'SELECT 1'",
    "SELECT 1; DROP TABLE public.orders",
  ];
  for (const s of bad) assert.notEqual(await refuseStatement(s, tables), null, s);
});

test("one broken statement does not take the rest of the file down", async () => {
  assert.deepEqual(roughSplit("SELECT ';' ; -- a; b\nCREATE FUNCTION f() AS $x$ a; b $x$; SELEC 1;"), ["SELECT ';'", "-- a; b\nCREATE FUNCTION f() AS $x$ a; b $x$", "SELEC 1"]);
  const sb = await createSupabaseSandbox();
  try {
    const r = await rebuildProject(sb, [
      { path: "1_policies.sql", sql: "ALTER TABLE notes ENABLE ROW LEVEL SECURITY;" },
      { path: "2_tables.sql", sql: "CREATE TABLE notes (id int PRIMARY KEY, embedding vector(1536));\nCREATE TABEL oops (id int);\nCREATE EXTENSION vector;" },
    ]);
    // The rule came before its table: it is applied once the table exists.
    assert.deepEqual(r.issues.map((i) => i.kind), ["Unparsed", "CreateExtensionStmt"]);
    assert.equal((await sb.query<{ rls: boolean }>("SELECT relrowsecurity AS rls FROM pg_class WHERE relname = 'notes'")).rows[0].rls, true);
  } finally {
    sb.close();
  }
});

test("finds the migrations of a repository", () => {
  assert.deepEqual(parseRepoUrl("https://github.com/acme/shop.git"), { owner: "acme", repo: "shop" });
  assert.deepEqual(parseRepoUrl("github.com/acme/shop/tree/main"), { owner: "acme", repo: "shop" });
  assert.equal(parseRepoUrl("https://gitlab.com/acme/shop"), null);
  const got = pickMigrations(["a.sql", "apps/web/supabase/migrations/10_b.sql", "apps/web/supabase/migrations/9_a.sql", "apps/web/supabase/migrations/seed.sql", "old/supabase/migrations/1.sql"]);
  assert.deepEqual(got, { folder: "apps/web/supabase/migrations", paths: ["apps/web/supabase/migrations/9_a.sql", "apps/web/supabase/migrations/10_b.sql"] });
  assert.equal(pickMigrations(["prisma/migrations/1/migration.sql"]), null);
});

test("a project without tables is an input error", async () => {
  await assert.rejects(runAccessCheck([{ path: "a.sql", sql: "SELECT 1;" }], createLlmContext()), EmptyProjectError);
});

/** Answers the judging call sensibly and every repair call with the same rules. */
function modelThatWrites(rules: string[] | Record<string, string[]>, judged: { table: string; class: string }[] = [{ table: "orders", class: "personal" }]): LlmContext {
  const fixes = Object.entries(Array.isArray(rules) ? { orders: rules } : rules).map(([table, statements]) => ({ table, statements, summary: "Closes the leak." }));
  const usage = { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } };
  const model = new MockLanguageModelV4({
    modelId: "mock",
    doGenerate: async ({ prompt }) => {
      const judging = JSON.stringify(prompt).includes("Judge these tables");
      const body = judging ? { tables: judged.map((t) => ({ ...t, extraPrivateColumns: [], reason: "Belongs to somebody.", sure: true })) } : { fixes };
      return { content: [{ type: "text", text: JSON.stringify(body) }], finishReason: { unified: "stop", raw: "stop" }, usage, warnings: [] };
    },
  });
  const ref = { provider: "openai" as const, modelId: "mock", model };
  return { enabled: true, byok: null, providers: [{ name: "openai", fast: ref, reasoning: ref }], routing: parseRouting(""), down: new Map() };
}

const ORDERS = [{ path: "1.sql", sql: "CREATE TABLE orders (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES auth.users(id), email text);" }];

test("a model's fix that locks the owner out is rejected, and the rule engine takes over", async () => {
  const r = await runAccessCheck(ORDERS, modelThatWrites(["ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY"]));
  assert.deepEqual(r.iterations.map((i) => [i.author, i.passed]), [["llm", false], ["llm", false], ["rules", true]]);
  assert.match(r.iterations[0].failures.join(), /The owner can no longer read orders/);
  assert.equal(r.status, "fixed");
  assert.equal(r.fixes[0].author, "rules");
});

test("a model's fix that leaves the door open is rejected; a good one is kept", async () => {
  const open = await runAccessCheck(ORDERS, modelThatWrites(["ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY", 'CREATE POLICY "all" ON public.orders FOR ALL USING (true)']));
  assert.match(open.iterations[0].failures.join(), /Still open/);
  const good = await runAccessCheck(ORDERS, modelThatWrites(["ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY", 'CREATE POLICY "own" ON public.orders FOR ALL TO authenticated USING ((SELECT auth.uid()) = user_id)']));
  assert.deepEqual(good.iterations.map((i) => [i.author, i.passed]), [["llm", true]]);
  assert.equal(good.fixes[0].author, "llm");
});

test("a model may doubt that a table is private, not what kind of private it is", async () => {
  const rules = ["ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY", 'CREATE POLICY "own" ON public.orders FOR ALL TO authenticated USING ((SELECT auth.uid()) = user_id)'];
  const internal = await runAccessCheck(ORDERS, modelThatWrites(rules, [{ table: "orders", class: "internal" }]));
  assert.ok(internal.findings.find((f) => f.id === "orders:leak")?.sure);
  const open = await runAccessCheck(ORDERS, modelThatWrites(rules, [{ table: "orders", class: "public" }]));
  assert.equal(open.findings.find((f) => f.id === "orders:leak")?.question, "purpose");
});

const TEAM = [
  {
    path: "1.sql",
    sql: `CREATE TABLE teams (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text);
      CREATE TABLE team_members (team_id uuid REFERENCES teams(id), user_id uuid REFERENCES auth.users(id), PRIMARY KEY (team_id, user_id));
      ALTER TABLE teams ENABLE ROW LEVEL SECURITY; ALTER TABLE team_members ENABLE ROW LEVEL SECURITY;
      CREATE POLICY "own memberships" ON team_members FOR SELECT USING (auth.uid() = user_id);
      CREATE TABLE invoices (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), team_id uuid NOT NULL REFERENCES teams(id), iban text);
      CREATE TABLE payments (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), team_id uuid NOT NULL REFERENCES teams(id), card_number text);`,
  },
];
const SHARED = [{ table: "invoices", class: "shared" }, { table: "payments", class: "shared" }];
const teamRules = (table: string, condition: string) => [`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY`, `CREATE POLICY "team" ON public.${table} FOR ALL TO authenticated USING (${condition})`];

test("a model that forgets the membership helper still gets its rules proven", async () => {
  const probe = await runAccessCheck(TEAM, createLlmContext());
  const call = /team_id IN \(SELECT (private\.\w+\(\))\)/.exec(probe.migration)?.[1];
  assert.ok(call, probe.migration);
  const r = await runAccessCheck(TEAM, modelThatWrites({ invoices: teamRules("invoices", `team_id IN (SELECT ${call})`), payments: teamRules("payments", `team_id IN (SELECT ${call})`) }, SHARED));
  assert.deepEqual(r.iterations.map((i) => [i.author, i.passed]), [["llm", true]], JSON.stringify(r.iterations));
  assert.equal(r.status, "fixed");
  assert.equal(r.migration.match(/CREATE OR REPLACE FUNCTION/g)?.length, 1);
});

test("rules PostgreSQL refuses are reported for every table at once, and none is given up", async () => {
  const r = await runAccessCheck(TEAM, modelThatWrites({ invoices: teamRules("invoices", "no_such_function()"), payments: teamRules("payments", "no_such_function()") }, SHARED));
  assert.equal(r.iterations[0].failures.length, 2, r.iterations[0].failures.join("\n"));
  assert.equal(r.status, "fixed");
  assert.deepEqual(r.fixes.map((f) => f.author), ["rules", "rules"]);
});
