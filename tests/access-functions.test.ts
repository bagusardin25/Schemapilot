import "./helpers/deterministic-env";
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAccessCheck, type AccessReport, type CheckOptions } from "../src/server/access/check";
import { refuseStatement } from "../src/server/access/repair";
import { createLlmContext } from "../src/server/llm/providers";

/** Functions the API offers: called as a stranger, judged by what they did, and shut with a proof. */

const check = (sql: string, opts: CheckOptions = {}) => runAccessCheck([{ path: "20250101000000_init.sql", sql }], createLlmContext(), opts);
const proven = (r: AccessReport) => r.findings.filter((f) => f.sure).map((f) => f.id).sort();
const asked = (r: AccessReport) => r.findings.filter((f) => !f.sure).map((f) => f.id).sort();
const passed = (r: AccessReport) => assert.deepEqual(r.gates.map((g) => [g.gate, g.passed]), [["closed", true], ["still_works", true], ["safe_to_ship", true]], JSON.stringify(r.gates));

const PATIENTS = `
  CREATE TABLE patients (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES auth.users(id), phone text, diagnosis text);
  ALTER TABLE patients ENABLE ROW LEVEL SECURITY;
  CREATE POLICY "own" ON patients FOR ALL USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);`;

test("a function that hands out somebody else's rows is found although the table is locked, and follows the rules afterwards", async () => {
  const r = await check(`${PATIENTS}
    CREATE FUNCTION get_patient(p_user_id uuid) RETURNS SETOF patients LANGUAGE sql SECURITY DEFINER AS $$ SELECT * FROM patients WHERE user_id = p_user_id $$;`);
  assert.deepEqual(proven(r), ["get_patient():function_leak"]);
  assert.equal(r.status, "fixed");
  assert.match(r.migration, /ALTER FUNCTION public\."?get_patient"?\(uuid\) SECURITY INVOKER;/);
  assert.match(r.rollback, /ALTER FUNCTION public\."?get_patient"?\(uuid\) SECURITY DEFINER;/);
  passed(r);
  const [f] = r.findings;
  assert.equal(f.breakIn?.actor, "visitor");
  assert.equal(f.breakIn?.before.row?.diagnosis, "Type 2 diabetes");
  assert.equal(f.fixed, true);
  assert.deepEqual(r.functions, [{ fn: "get_patient()", callers: "anyone", verdict: "bad", note: undefined }]);
});

test("a function that gives out credit is left to the server", async () => {
  const r = await check(`
    CREATE TABLE profiles (id uuid PRIMARY KEY REFERENCES auth.users(id), credits integer NOT NULL DEFAULT 0);
    ALTER TABLE profiles ENABLE ROW LEVEL SECURITY;
    CREATE POLICY "own" ON profiles FOR SELECT USING (auth.uid() = id);
    CREATE FUNCTION add_credits(p_user_id uuid, p_amount integer) RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN UPDATE profiles SET credits = credits + p_amount WHERE id = p_user_id; END $$;`);
  assert.deepEqual(proven(r), ["add_credits():function_promotion"]);
  assert.match(r.migration, /REVOKE EXECUTE ON FUNCTION public\."?add_credits"?\(uuid, integer\) FROM PUBLIC, anon, authenticated;/);
  assert.match(r.migration, /GRANT EXECUTE ON FUNCTION public\."?add_credits"?\(uuid, integer\) TO service_role;/);
  assert.match(r.appChanges.join(), /Only your server can call add_credits\(\) now/);
  passed(r);
});

test("a check that is neither true nor false without an account lets visitors through", async () => {
  const r = await check(`
    CREATE TABLE orders (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), buyer_id uuid NOT NULL REFERENCES auth.users(id), status text NOT NULL DEFAULT 'pending', address text);
    ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
    CREATE POLICY "own" ON orders FOR SELECT USING (auth.uid() = buyer_id);
    CREATE FUNCTION cancel_order(p_order_id uuid) RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$
    DECLARE v_buyer uuid; BEGIN
      SELECT buyer_id INTO v_buyer FROM orders WHERE id = p_order_id;
      IF v_buyer <> auth.uid() THEN RAISE EXCEPTION 'Not your order' USING ERRCODE = '42501'; END IF;
      UPDATE orders SET status = 'cancelled' WHERE id = p_order_id;
    END $$;`);
  assert.deepEqual(proven(r), ["cancel_order():function_tamper"]);
  assert.match(r.findings[0].cause, /without an account/);
  // The buyer keeps cancelling: only the visitor is locked out.
  assert.match(r.migration, /REVOKE EXECUTE ON FUNCTION public\."?cancel_order"?\(uuid\) FROM PUBLIC, anon;/);
  passed(r);
});

test("functions that ask who is calling, helpers of rules and public lists are left alone", async () => {
  const r = await check(`${PATIENTS}
    CREATE TABLE user_roles (user_id uuid NOT NULL REFERENCES auth.users(id), role text NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')), PRIMARY KEY (user_id, role));
    ALTER TABLE user_roles ENABLE ROW LEVEL SECURITY;
    CREATE FUNCTION has_role(_user_id uuid, _role text) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER AS $$ SELECT EXISTS (SELECT 1 FROM user_roles WHERE user_id = _user_id AND role = _role) $$;
    CREATE POLICY "admins" ON patients FOR SELECT USING (has_role(auth.uid(), 'admin'));
    CREATE FUNCTION my_patient() RETURNS SETOF patients LANGUAGE sql STABLE SECURITY DEFINER AS $$ SELECT * FROM patients WHERE user_id = auth.uid() $$;
    CREATE FUNCTION all_patients() RETURNS SETOF patients LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN IF NOT has_role(auth.uid(), 'admin') THEN RAISE EXCEPTION 'no'; END IF; RETURN QUERY SELECT * FROM patients; END $$;
    CREATE TABLE posts (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), title text NOT NULL, views integer NOT NULL DEFAULT 0);
    ALTER TABLE posts ENABLE ROW LEVEL SECURITY;
    CREATE POLICY "Anyone can read posts" ON posts FOR SELECT USING (true);
    CREATE FUNCTION count_view(p_post_id uuid) RETURNS void LANGUAGE sql SECURITY DEFINER AS $$ UPDATE posts SET views = views + 1 WHERE id = p_post_id $$;`);
  assert.equal(r.status, "clean", JSON.stringify(r.findings));
  assert.ok(r.functions?.every((f) => f.verdict === "fine"), JSON.stringify(r.functions));
});

test("founding a team makes its founder the owner, which is no trick", async () => {
  const r = await check(`
    CREATE TABLE schools (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text);
    ALTER TABLE schools ENABLE ROW LEVEL SECURITY;
    CREATE TABLE profiles (id uuid PRIMARY KEY REFERENCES auth.users(id), school_id uuid REFERENCES schools(id), role text NOT NULL DEFAULT 'student');
    ALTER TABLE profiles ENABLE ROW LEVEL SECURITY;
    CREATE POLICY "own" ON profiles FOR SELECT USING (auth.uid() = id);
    CREATE FUNCTION create_school(p_name text) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER AS $$ DECLARE v uuid; BEGIN
      INSERT INTO schools (name) VALUES (p_name) RETURNING id INTO v;
      UPDATE profiles SET role = 'admin', school_id = v WHERE id = auth.uid(); RETURN v; END $$;`);
  assert.deepEqual(proven(r), []);
});

test("an id that somebody must be given first makes it a question, and the answer is carried out", async () => {
  const sql = `
    CREATE TABLE invoices (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES auth.users(id), billing_address text, iban text);
    ALTER TABLE invoices ENABLE ROW LEVEL SECURITY;
    CREATE POLICY "own" ON invoices FOR SELECT USING (auth.uid() = user_id);
    CREATE FUNCTION get_invoice(p_invoice_id uuid) RETURNS SETOF invoices LANGUAGE sql SECURITY DEFINER AS $$ SELECT * FROM invoices WHERE id = p_invoice_id $$;`;
  const first = await check(sql);
  assert.deepEqual(proven(first), []);
  assert.deepEqual(asked(first), ["get_invoice():function_leak"]);
  const closed = await check(sql, { answers: { "get_invoice():function_leak": "close" } });
  assert.equal(closed.status, "fixed");
  passed(closed);
  const kept = await check(sql, { answers: { "get_invoice():function_leak": "keep" } });
  assert.equal(kept.status, "clean");
  assert.equal(kept.accepted?.length, 1);
});

test("a function that runs any SQL it is given is found, and the repaired tables and the function are proven together", async () => {
  const r = await check(`
    CREATE TABLE notes (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES auth.users(id), body text);
    CREATE FUNCTION exec_sql(query text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN EXECUTE query; END $$;`);
  assert.ok(proven(r).includes("exec_sql():function_tamper"), proven(r).join());
  assert.ok(proven(r).includes("notes:leak"), proven(r).join());
  assert.match(r.findings.find((f) => f.table === "exec_sql()")!.title, /run any SQL/);
  assert.equal(r.status, "fixed");
  passed(r);
});

test("a function that might never end is not called, and that is said", async () => {
  const r = await check(`${PATIENTS}
    CREATE FUNCTION wait_for_it() RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN WHILE true LOOP PERFORM 1; END LOOP; END $$;`);
  assert.equal(r.status, "clean");
  assert.equal(r.functions?.[0].verdict, "untried");
  assert.match(r.functions?.[0].note ?? "", /loop/);
});

test("a fix may only take rights away from the function it is about", async () => {
  const about = new Set(["get_patient()"]);
  assert.equal(await refuseStatement("ALTER FUNCTION public.get_patient(uuid) SECURITY INVOKER", about), null);
  assert.match((await refuseStatement("ALTER FUNCTION public.get_patient(uuid) SECURITY DEFINER", about)) ?? "", /caller's rights/);
  assert.match((await refuseStatement("ALTER FUNCTION public.get_patient(uuid) OWNER TO postgres", about)) ?? "", /not an access statement|caller's rights/);
  assert.match((await refuseStatement("ALTER FUNCTION public.other(uuid) SECURITY INVOKER", about)) ?? "", /no finding/);
});
