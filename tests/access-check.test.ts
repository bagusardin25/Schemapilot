import "./helpers/deterministic-env";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { runAccessCheck, type AccessReport, type CheckOptions } from "../src/server/access/check";
import { createLlmContext } from "../src/server/llm/providers";

/** Whole access checks on small Supabase projects, without a model: the rule engine writes the fixes. */

after(() => {
  setTimeout(() => process.exit(process.exitCode ?? 0), 50).unref();
});

const check = (sql: string, opts: CheckOptions = {}) => runAccessCheck([{ path: "20250101000000_init.sql", sql }], createLlmContext(), opts);
const proven = (r: AccessReport) => r.findings.filter((f) => f.sure).map((f) => `${f.table}:${f.kind}`);
const passed = (r: AccessReport) => assert.deepEqual(r.gates.map((g) => [g.gate, g.passed]), [["closed", true], ["still_works", true], ["safe_to_ship", true]], JSON.stringify(r.gates));

const SIGNUP = `
  CREATE TABLE profiles (id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE, full_name text, role text NOT NULL DEFAULT 'customer');
  ALTER TABLE profiles ENABLE ROW LEVEL SECURITY;
  CREATE POLICY "own profile" ON profiles FOR SELECT USING (auth.uid() = id);
  CREATE FUNCTION handle_new_user() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
  BEGIN INSERT INTO profiles (id, full_name) VALUES (NEW.id, NEW.raw_user_meta_data ->> 'full_name'); RETURN NEW; END $$;
  CREATE TRIGGER on_signup AFTER INSERT ON auth.users FOR EACH ROW EXECUTE FUNCTION handle_new_user();`;

test("a rule named after the server that admits everybody is found, limited to the server and proven", async () => {
  const r = await check(`
    CREATE TABLE orders (id bigserial PRIMARY KEY, user_id uuid NOT NULL REFERENCES auth.users(id), customer_email text NOT NULL, total numeric(10,2) NOT NULL);
    ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
    CREATE POLICY "Users read own orders" ON orders FOR SELECT USING (auth.uid() = user_id);
    CREATE POLICY "Service role full access to orders" ON orders FOR ALL USING (true);`);
  assert.equal(r.status, "fixed");
  assert.deepEqual(proven(r).sort(), ["orders:forge", "orders:leak", "orders:tamper"]);
  assert.match(r.findings[0].title, /without logging in/);
  assert.match(r.migration, /ALTER POLICY "Service role full access to orders" ON public\."?orders"? TO service_role;/);
  passed(r);
  const orders = r.tables.find((t) => t.table === "orders")!;
  assert.deepEqual(orders.visitor.read, { before: true, after: false, intended: false });
  assert.match(r.rollback, /CREATE POLICY "Service role full access to orders".* FOR ALL TO PUBLIC USING \(true\);/);
});

test("Row Level Security that was never switched on: owners keep their rows, strangers lose them", async () => {
  const r = await check(`
    CREATE TABLE orders (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES auth.users(id), shipping_address text);
    CREATE TABLE order_items (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), order_id uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE, product text, qty int NOT NULL CHECK (qty > 0));`);
  assert.equal(r.status, "fixed");
  assert.ok(proven(r).includes("orders:leak") && proven(r).includes("order_items:tamper"), proven(r).join());
  assert.match(r.migration, /EXISTS \(SELECT 1 FROM public\."?orders"? p WHERE/);
  passed(r);
});

test("a customer who can edit their own role is stopped without losing the rest of the profile", async () => {
  const r = await check(`${SIGNUP}
    CREATE POLICY "edit own profile" ON profiles FOR UPDATE USING (auth.uid() = id);
    CREATE FUNCTION is_admin() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$ SELECT EXISTS (SELECT 1 FROM profiles WHERE id = auth.uid() AND role = 'admin') $$;`);
  assert.deepEqual(proven(r), ["profiles:self_promotion"]);
  assert.equal(r.findings[0].severity, "critical");
  assert.match(r.findings[0].title, /make themselves an admin/);
  assert.match(r.migration, /REVOKE UPDATE ON public\."?profiles"? FROM anon, authenticated;/);
  assert.doesNotMatch(/GRANT UPDATE \(([^)]*)\)/.exec(r.migration)![1], /role/);
  passed(r);
});

test("a trigger that puts the old role back counts as protection", async () => {
  const r = await check(`${SIGNUP}
    CREATE POLICY "edit own profile" ON profiles FOR UPDATE USING (auth.uid() = id);
    CREATE FUNCTION keep_role() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.role := OLD.role; RETURN NEW; END $$;
    CREATE TRIGGER keep_role BEFORE UPDATE ON profiles FOR EACH ROW EXECUTE FUNCTION keep_role();`);
  assert.equal(r.status, "clean", JSON.stringify(r.findings));
});

test("strangers get the role the project's own signup gives them", async () => {
  const staff = (role: string) => `${SIGNUP.replace("'customer'", `'${role}'`)}
    CREATE TABLE patients (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL, diagnosis text);
    ALTER TABLE patients ENABLE ROW LEVEL SECURITY;
    CREATE POLICY "reception manages patients" ON patients FOR ALL USING ((SELECT role FROM profiles WHERE id = auth.uid()) = 'receptionist');`;
  const open = await check(staff("receptionist"));
  assert.ok(open.findings.some((f) => f.table === "patients" && f.kind === "leak"), JSON.stringify(open.findings));
  const closed = await check(staff("customer"));
  assert.equal(closed.findings.filter((f) => f.table === "patients").length, 0);
});

test("published rows, public catalogues and shop addresses are not called leaks", async () => {
  const r = await check(`
    CREATE TABLE posts (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), author_id uuid NOT NULL REFERENCES auth.users(id), title text NOT NULL, is_published boolean NOT NULL DEFAULT false);
    ALTER TABLE posts ENABLE ROW LEVEL SECURITY;
    CREATE POLICY "published or own" ON posts FOR SELECT USING (is_published = true OR auth.uid() = author_id);
    CREATE POLICY "write own" ON posts FOR ALL USING (auth.uid() = author_id);
    CREATE TABLE stores (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text, address text, phone text);
    ALTER TABLE stores ENABLE ROW LEVEL SECURITY;
    CREATE POLICY "Anyone can view stores" ON stores FOR SELECT USING (true);
    CREATE TABLE contact_messages (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text, message text);
    ALTER TABLE contact_messages ENABLE ROW LEVEL SECURITY;
    CREATE POLICY "Anyone can write to us" ON contact_messages FOR INSERT TO anon, authenticated WITH CHECK (true);`);
  assert.equal(r.status, "clean", JSON.stringify(r.findings));
  assert.equal(r.migration, "");
});

test("private columns of a public table are hidden and the app change is spelled out", async () => {
  const r = await check(`
    CREATE TABLE profiles (id uuid PRIMARY KEY REFERENCES auth.users(id), username text, phone text);
    ALTER TABLE profiles ENABLE ROW LEVEL SECURITY;
    CREATE POLICY "Public profiles are viewable by everyone" ON profiles FOR SELECT USING (true);`);
  assert.deepEqual(proven(r), ["profiles:column_leak"]);
  assert.match(r.migration, /GRANT SELECT \("?id"?, "?username"?\) ON public\."?profiles"? TO anon, authenticated;/);
  assert.match(r.appChanges.join(), /my_profiles/);
  passed(r);
});

test("whether every signed-in user may read is a question until the developer answers it", async () => {
  const sql = `
    CREATE TABLE patients (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), created_by uuid NOT NULL REFERENCES auth.users(id), phone text, diagnosis text);
    ALTER TABLE patients ENABLE ROW LEVEL SECURITY;
    CREATE POLICY "Signed-in users can view patients" ON patients FOR SELECT TO authenticated USING (true);`;
  const unknown = await check(sql);
  assert.equal(unknown.status, "questions");
  assert.equal(unknown.findings[0].question, "signup");
  const open = await check(sql, { openSignup: true });
  assert.equal(open.status, "fixed");
  passed(open);
  const invited = await check(sql, { openSignup: false });
  assert.equal(invited.status, "clean", JSON.stringify(invited.findings));
});

test("teammates keep reaching shared rows and the membership check does not recurse", async () => {
  const r = await check(`
    CREATE TABLE teams (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text);
    CREATE TABLE team_members (team_id uuid NOT NULL REFERENCES teams(id), user_id uuid NOT NULL REFERENCES auth.users(id), PRIMARY KEY (team_id, user_id));
    ALTER TABLE team_members ENABLE ROW LEVEL SECURITY;
    CREATE POLICY "own memberships" ON team_members FOR SELECT USING (auth.uid() = user_id);
    CREATE TABLE documents (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), team_id uuid NOT NULL REFERENCES teams(id), body text, client_email text);`);
  assert.ok(proven(r).includes("documents:leak"), proven(r).join());
  assert.match(r.migration, /CREATE OR REPLACE FUNCTION private\./);
  passed(r);
});
