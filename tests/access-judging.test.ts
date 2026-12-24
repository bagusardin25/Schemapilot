import "./helpers/deterministic-env";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { sampleById } from "../src/lib/samples";
import { runAccessCheck, type AccessReport, type CheckOptions } from "../src/server/access/check";
import { createLlmContext } from "../src/server/llm/providers";

/**
 * What counts as proven, what is only asked, and what the developer's answer does. Most of these
 * tables come from public projects that an earlier version accused wrongly.
 */

after(() => {
  setTimeout(() => process.exit(process.exitCode ?? 0), 50).unref();
});

const check = (sql: string, opts: CheckOptions = {}) => runAccessCheck([{ path: "20250101000000_init.sql", sql }], createLlmContext(), opts);
const proven = (r: AccessReport) => r.findings.filter((f) => f.sure).map((f) => f.id).sort();
const asked = (r: AccessReport) => r.findings.filter((f) => !f.sure).map((f) => `${f.id}?${f.question}`).sort();
const passed = (r: AccessReport) => assert.deepEqual(r.gates.map((g) => [g.gate, g.passed]), [["closed", true], ["still_works", true], ["safe_to_ship", true]], JSON.stringify(r.gates));

const own = (t: string, column = "user_id") => `ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY; CREATE POLICY "own ${t}" ON ${t} FOR ALL USING (auth.uid() = ${column}) WITH CHECK (auth.uid() = ${column});`;

test("who is speaking in a chat is not a way to become an admin", async () => {
  const r = await check(`
    CREATE TABLE messages (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES auth.users(id), role text NOT NULL, content text NOT NULL);
    CREATE TABLE prompts (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES auth.users(id), role text NOT NULL CHECK (role IN ('user', 'assistant', 'system')), body text);
    ${own("messages")} ${own("prompts")}
    CREATE FUNCTION last_role(m uuid) RETURNS text LANGUAGE sql STABLE AS $$ SELECT role FROM messages WHERE id = m $$;`);
  assert.equal(r.status, "clean", JSON.stringify(r.findings));
});

test("a job title on a profile is asked about, a role the rules look at is proven", async () => {
  const profiles = (more: string) => check(`
    CREATE TABLE profiles (id uuid PRIMARY KEY REFERENCES auth.users(id), name text, role text NOT NULL, bio text);
    ${own("profiles", "id")} ${more}`);
  const title = await profiles("");
  assert.deepEqual(proven(title), []);
  assert.deepEqual(asked(title), ["profiles:self_promotion?purpose"]);
  const power = await profiles("CREATE FUNCTION is_admin() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER AS $$ SELECT EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid() AND role = 'admin') $$;");
  assert.deepEqual(proven(power), ["profiles:self_promotion"]);
  assert.match(power.findings[0].title, /make themselves an admin/);
  // auth.role() in a rule says nothing about the column.
  const other = await profiles(`CREATE POLICY "signed in" ON profiles FOR SELECT USING (auth.role() = 'service_role');`);
  assert.deepEqual(proven(other), []);
});

test("somebody's own bookkeeping may hold any balance", async () => {
  const r = await check(`
    CREATE TABLE accounts (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES auth.users(id), name text, balance numeric(12,2) NOT NULL DEFAULT 0);
    ${own("accounts")}
    CREATE TABLE wallets (user_id uuid PRIMARY KEY REFERENCES auth.users(id), credits int NOT NULL DEFAULT 0);
    ${own("wallets")}`);
  assert.deepEqual(proven(r), ["wallets:self_promotion"], JSON.stringify(r.findings.map((f) => f.title)));
});

test("rows of a room that is public by design are a question", async () => {
  const r = await check(`
    CREATE TABLE rooms (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id uuid NOT NULL REFERENCES auth.users(id), name text, is_private boolean NOT NULL DEFAULT false);
    CREATE TABLE room_members (room_id uuid NOT NULL REFERENCES rooms(id), user_id uuid NOT NULL REFERENCES auth.users(id), PRIMARY KEY (room_id, user_id));
    ALTER TABLE rooms ENABLE ROW LEVEL SECURITY; ALTER TABLE room_members ENABLE ROW LEVEL SECURITY;
    CREATE POLICY "public rooms" ON rooms FOR SELECT USING (NOT is_private OR auth.uid() = owner_id);
    CREATE POLICY "members of a visible room are listed" ON room_members FOR SELECT USING (EXISTS (SELECT 1 FROM rooms r WHERE r.id = room_id AND NOT r.is_private));`);
  assert.deepEqual(proven(r), [], JSON.stringify(r.findings));
  assert.ok(asked(r).includes("room_members:leak?purpose"), asked(r).join());
});

test("an insert that cannot name anybody else is no forgery", async () => {
  const r = await check(`
    CREATE TABLE verifications (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id), document text NOT NULL CHECK (document IN ('passport', 'license')));
    ALTER TABLE verifications ENABLE ROW LEVEL SECURITY;
    CREATE POLICY "own" ON verifications FOR INSERT TO authenticated WITH CHECK (user_id = auth.uid());
    REVOKE ALL ON verifications FROM anon, authenticated;
    GRANT SELECT, INSERT (document) ON verifications TO authenticated;`);
  assert.equal(r.status, "clean", JSON.stringify(r.findings));
});

test("the person a row is about is not the person it belongs to", async () => {
  const r = await check(`
    CREATE TABLE reports (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), reporter_id uuid NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id), user_id uuid REFERENCES auth.users(id), reason text NOT NULL);
    ALTER TABLE reports ENABLE ROW LEVEL SECURITY;
    CREATE POLICY "report somebody" ON reports FOR INSERT TO authenticated WITH CHECK (reporter_id = auth.uid());`);
  assert.equal(r.status, "clean", JSON.stringify(r.findings));
});

test("strangers are not on the team's list of e-mail addresses", async () => {
  const r = await check(`
    CREATE TABLE agents_registry (email text PRIMARY KEY, agent_id text UNIQUE NOT NULL);
    CREATE TABLE leads (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text, phone text);
    CREATE FUNCTION is_agent() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER AS $$ SELECT EXISTS (SELECT 1 FROM public.agents_registry WHERE email = auth.jwt() ->> 'email') $$;
    ALTER TABLE agents_registry ENABLE ROW LEVEL SECURITY; ALTER TABLE leads ENABLE ROW LEVEL SECURITY;
    CREATE POLICY "agents read leads" ON leads FOR SELECT USING (is_agent());`);
  assert.equal(r.status, "clean", JSON.stringify(r.findings));
});

test("counting visits is open to visitors on purpose, reading what visitors sent is not", async () => {
  const r = await check(`
    CREATE TABLE page_views (id bigserial PRIMARY KEY, user_id uuid REFERENCES auth.users(id), route text NOT NULL);
    ALTER TABLE page_views ENABLE ROW LEVEL SECURITY;
    CREATE POLICY "count" ON page_views FOR INSERT WITH CHECK (auth.role() = 'authenticated' OR auth.uid() IS NULL);
    CREATE TABLE contact_submissions (id bigserial PRIMARY KEY, email text NOT NULL, message text);
    ALTER TABLE contact_submissions ENABLE ROW LEVEL SECURITY;
    CREATE POLICY "Anyone can submit" ON contact_submissions FOR INSERT WITH CHECK (true);
    CREATE POLICY "Anyone can view submissions" ON contact_submissions FOR SELECT USING (true);`);
  assert.deepEqual(proven(r), []);
  assert.deepEqual(asked(r), ["contact_submissions:leak?purpose"]);
});

test("only the rule that lets strangers in is blamed", async () => {
  const r = await check(`
    CREATE TABLE bookings (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES auth.users(id), phone text, paid boolean NOT NULL DEFAULT false);
    ALTER TABLE bookings ENABLE ROW LEVEL SECURITY;
    CREATE POLICY "own bookings" ON bookings FOR SELECT USING (auth.uid() = user_id);
    CREATE POLICY "demo" ON bookings FOR SELECT USING (user_id IS NOT NULL OR paid);`);
  const leak = r.findings.find((f) => f.id === "bookings:leak")!;
  assert.ok(leak.sure);
  assert.deepEqual(leak.policies, ["demo"]);
});

const MEMBERS_ONLY = (gate: string) => `
  ${gate}
  CREATE TABLE messages (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), sender_id uuid NOT NULL REFERENCES auth.users(id), room_id uuid, body text);
  ALTER TABLE messages ENABLE ROW LEVEL SECURITY;`;

test("a club shows its members everything, which matters only when anybody can join", async () => {
  const sql = `${MEMBERS_ONLY("CREATE TABLE members (id uuid PRIMARY KEY REFERENCES auth.users(id), name text); ALTER TABLE members ENABLE ROW LEVEL SECURITY;")}
    CREATE FUNCTION is_member() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$ SELECT EXISTS (SELECT 1 FROM members WHERE id = auth.uid()) $$;
    CREATE POLICY "members read" ON messages FOR SELECT TO authenticated USING (is_member());`;
  const r = await check(sql);
  assert.ok(asked(r).includes("messages:leak?signup"), JSON.stringify(r.findings.map((f) => f.id)));
  assert.deepEqual(proven(await check(sql, { openSignup: false })), []);
  assert.ok(proven(await check(sql, { openSignup: true })).includes("messages:leak"));
});

test("asking for any team instead of this row's team is a hole", async () => {
  // Inside the subquery "team_id" means tm.team_id, so the rule never looks at the row.
  const r = await check(`
    CREATE TABLE teams (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text);
    CREATE TABLE team_members (team_id uuid NOT NULL REFERENCES teams(id), user_id uuid NOT NULL REFERENCES auth.users(id), PRIMARY KEY (team_id, user_id));
    CREATE TABLE projects (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), team_id uuid NOT NULL REFERENCES teams(id), name text);
    ALTER TABLE teams ENABLE ROW LEVEL SECURITY; ALTER TABLE team_members ENABLE ROW LEVEL SECURITY; ALTER TABLE projects ENABLE ROW LEVEL SECURITY;
    CREATE POLICY "own" ON team_members FOR SELECT USING (user_id = auth.uid());
    CREATE POLICY "team projects" ON projects FOR ALL USING (EXISTS (SELECT 1 FROM team_members tm WHERE tm.team_id = team_id AND tm.user_id = auth.uid()));`);
  assert.ok(proven(r).includes("projects:tamper"), JSON.stringify(r.findings.map((f) => [f.id, f.sure])));
  assert.equal(r.status, "fixed");
  passed(r);
});

test("a room that is open to everybody inside a helper function is a question too", async () => {
  const r = await check(`${MEMBERS_ONLY("CREATE TABLE rooms (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), is_private boolean NOT NULL DEFAULT false);")}
    ALTER TABLE rooms ENABLE ROW LEVEL SECURITY;
    ALTER TABLE messages ADD FOREIGN KEY (room_id) REFERENCES rooms(id);
    CREATE FUNCTION can_enter(r uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$ SELECT EXISTS (SELECT 1 FROM rooms WHERE id = r AND NOT is_private) $$;
    CREATE POLICY "read" ON messages FOR SELECT TO authenticated USING (can_enter(room_id));`);
  assert.deepEqual(proven(r), []);
  assert.ok(asked(r).includes("messages:leak?purpose"), asked(r).join());
});

test("a rule that calls itself through a function is reported as broken, not fatal", async () => {
  const r = await check(`
    CREATE TABLE profiles (id uuid PRIMARY KEY REFERENCES auth.users(id), role text NOT NULL DEFAULT 'user');
    ALTER TABLE profiles ENABLE ROW LEVEL SECURITY;
    CREATE FUNCTION is_admin() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid() AND lower(role) = 'admin') $$;
    CREATE POLICY "admins" ON profiles FOR ALL USING (is_admin());
    CREATE TABLE orders (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES auth.users(id), email text);`);
  assert.match(r.broken.map((b) => b.error).join(), /stack depth limit exceeded/);
  assert.ok(proven(r).includes("orders:leak"), "the rest of the project is still checked");
});

const TEAMS = (update: string) => `
  CREATE TABLE teams (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text, owner_id uuid NOT NULL REFERENCES auth.users(id));
  CREATE TABLE team_members (team_id uuid NOT NULL REFERENCES teams(id), user_id uuid NOT NULL REFERENCES auth.users(id), role text NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')), PRIMARY KEY (team_id, user_id));
  ALTER TABLE teams ENABLE ROW LEVEL SECURITY; ALTER TABLE team_members ENABLE ROW LEVEL SECURITY;
  CREATE FUNCTION runs_team(t uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$ SELECT EXISTS (SELECT 1 FROM teams WHERE id = t AND owner_id = auth.uid()) $$;
  CREATE POLICY "see own" ON team_members FOR SELECT USING (user_id = auth.uid() OR runs_team(team_id));
  CREATE POLICY "change" ON team_members FOR UPDATE USING (${update});`;

test("founders decide about roles in their team, ordinary members do not", async () => {
  const right = await check(TEAMS("runs_team(team_id)"));
  assert.ok(!right.findings.some((f) => f.kind === "self_promotion"), JSON.stringify(right.findings));
  const wrong = await check(TEAMS("user_id = auth.uid() OR runs_team(team_id)"));
  const f = wrong.findings.find((x) => x.id === "team_members:self_promotion")!;
  assert.ok(f.sure && f.fixed, JSON.stringify(wrong.iterations));
  assert.match(f.title, /^Any member can make themselves an admin of the team/);
  assert.equal(f.breakIn?.actor, "teammate");
  assert.match(wrong.appChanges.join(), /Let your server do it/);
});

test("a staff check next to the owner check is still a staff check, and price lists are public", async () => {
  const r = await check(`
    CREATE TABLE profiles (id uuid PRIMARY KEY REFERENCES auth.users(id), email text, role text NOT NULL DEFAULT 'solicitor' CHECK (role IN ('solicitor', 'partner')));
    ALTER TABLE profiles ENABLE ROW LEVEL SECURITY;
    CREATE FUNCTION is_staff() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$ SELECT EXISTS (SELECT 1 FROM profiles WHERE id = auth.uid() AND role IN ('solicitor', 'partner')) $$;
    CREATE POLICY "staff" ON profiles FOR SELECT TO authenticated USING (id = auth.uid() OR is_staff());
    CREATE TABLE subscription_plans (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text, stripe_price_id text, is_active boolean DEFAULT true);
    ALTER TABLE subscription_plans ENABLE ROW LEVEL SECURITY;
    CREATE POLICY "plans" ON subscription_plans FOR SELECT USING (is_active = true OR is_staff());`);
  assert.deepEqual(proven(r), []);
  assert.deepEqual(asked(r), ["profiles:leak?signup"]);
});

test("notifications are made for other people, audit entries are not", async () => {
  const table = (t: string) => `
    CREATE TABLE ${t} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES auth.users(id), body text);
    ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY;
    CREATE POLICY "read own" ON ${t} FOR SELECT USING (auth.uid() = user_id);
    CREATE POLICY "signed in can insert" ON ${t} FOR INSERT TO authenticated WITH CHECK (auth.uid() IS NOT NULL);`;
  const r = await check(table("notifications") + table("audit_log"));
  assert.deepEqual(proven(r), ["audit_log:forge"]);
  assert.deepEqual(asked(r), ["notifications:forge?purpose"]);
});

test("rules without the switch are proven to do nothing", async () => {
  const r = await check(`
    CREATE TABLE tickets (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, email text NOT NULL, message text NOT NULL);
    CREATE POLICY "tickets service only" ON tickets FOR ALL TO service_role USING (true) WITH CHECK (true);`);
  assert.ok(proven(r).includes("tickets:leak"), asked(r).join());
  assert.match(r.findings.find((f) => f.id === "tickets:leak")!.cause, /never switched on/);
  assert.equal(r.status, "fixed");
  passed(r);
});

test("a rule for admins that admits every account depends on who gets one", async () => {
  const sql = `
    CREATE TABLE orders (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), customer_email text NOT NULL, total numeric(10,2));
    ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
    CREATE POLICY "admin_all_orders" ON orders FOR ALL TO authenticated USING (true) WITH CHECK (true);`;
  const unknown = await check(sql);
  assert.deepEqual(proven(unknown), []);
  assert.ok(asked(unknown).length && asked(unknown).every((q) => q.endsWith("?signup")), asked(unknown).join());
  assert.equal((await check(sql, { openSignup: false })).status, "clean");
  const open = await check(sql, { openSignup: true });
  assert.equal(open.status, "fixed");
  assert.match(open.migration, /ALTER POLICY "?admin_all_orders"? ON public\."?orders"? TO service_role/);
  // The project tells admins from other accounts, so this rule forgot to.
  const both = await check(`CREATE FUNCTION is_admin() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT coalesce(auth.jwt() ->> 'role_name' = 'admin', false) $$;${sql}`);
  assert.ok(proven(both).includes("orders:leak"), asked(both).join());
});

const NOTES = `
  CREATE TABLE notes (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES auth.users(id), body text);
  ALTER TABLE notes ENABLE ROW LEVEL SECURITY;
  CREATE POLICY "write own" ON notes FOR INSERT WITH CHECK (auth.uid() = user_id);`;

test("an open door is closed or left open the way the developer says", async () => {
  const sql = `${NOTES} CREATE POLICY "Public can read notes" ON notes FOR SELECT USING (true);`;
  const first = await check(sql);
  assert.equal(first.status, "questions");
  assert.deepEqual(asked(first), ["notes:leak?purpose"]);

  const closed = await check(sql, { answers: { "notes:leak": "close" } });
  assert.equal(closed.status, "fixed");
  assert.deepEqual(proven(closed), ["notes:leak"]);
  passed(closed);
  assert.deepEqual(closed.tables[0].owner.read, { before: true, after: true, intended: true });

  const kept = await check(sql, { answers: { "notes:leak": "keep" } });
  assert.equal(kept.status, "clean", JSON.stringify(kept.findings));
  assert.deepEqual(kept.accepted?.map((a) => a.id), ["notes:leak"]);
});

test("private rows behind a rule that explains nothing need no question", async () => {
  const r = await check(`${NOTES} CREATE POLICY "p" ON notes FOR SELECT USING (true);`);
  assert.deepEqual(proven(r), ["notes:leak"]);
  assert.equal(r.status, "fixed");
});

test("a door left open on purpose survives the repair of its table", async () => {
  const sql = `CREATE TABLE shoutouts (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES auth.users(id), email text, body text);`;
  const closed = await check(sql);
  assert.ok(proven(closed).includes("shoutouts:leak"));
  const kept = await check(sql, { answers: { "shoutouts:leak": "keep" } });
  assert.equal(kept.status, "fixed");
  passed(kept);
  const t = kept.tables[0];
  assert.equal(t.visitor.read?.after, true);
  assert.equal(t.visitor.delete?.after, false);
});

test("people stop walking into other teams, and founders still get into their own", async () => {
  const files = sampleById("team-invoices")!.files;
  const first = await runAccessCheck(files, createLlmContext());
  assert.ok(asked(first).includes("organization_members:join?purpose"), asked(first).join());
  const r = await runAccessCheck(files, createLlmContext(), { answers: { "organization_members:join": "close" } });
  const join = r.findings.find((f) => f.id === "organization_members:join")!;
  assert.ok(join.sure && join.fixed, JSON.stringify(r.iterations));
  passed(r);
  assert.match(r.migration, /CREATE POLICY "Members can add people to their organization".*FOR INSERT.*created_by/);
  assert.match(r.appChanges.join(), /can no longer add themselves/);
});
