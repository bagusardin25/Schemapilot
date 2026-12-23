import "./helpers/deterministic-env";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { canonicalSchema, introspect } from "../src/server/engine/introspect";
import { applySchema, runStatements } from "../src/server/engine/migration";
import { assemblePatch, planMigration, type AssembledPatch, type MigrationPlan } from "../src/server/engine/rewrite";
import { withSandbox, type Sandbox } from "../src/server/sandbox/client";
import { splitStatements } from "../src/server/sql/parser";

/**
 * Column type changes on a live table: the generated scripts are run on the PGlite sandbox with
 * the application still writing between their phases, which is where they used to lose data.
 */

after(() => {
  // PGlite workers keep the process alive.
  setTimeout(() => process.exit(process.exitCode ?? 0), 50).unref();
});

interface Live {
  sb: Sandbox;
  plan: MigrationPlan;
  patch: AssembledPatch;
  /** Runs a script statement by statement; returns the error message, or null. */
  run: (sql: string) => Promise<string | null>;
  /** First column of every row, as text. */
  col: (sql: string) => Promise<(string | null)[]>;
  schema: () => Promise<string>;
}

async function live(input: { schemaSql: string; seedSql: string; migrationSql: string }, body: (l: Live) => Promise<void>) {
  await withSandbox({}, async (sb) => {
    await applySchema(sb, input.schemaSql);
    await sb.exec(input.seedSql);
    const plan = await planMigration(await splitStatements(input.migrationSql, "Migration SQL"), await introspect(sb));
    await body({
      sb,
      plan,
      patch: assemblePatch(plan, []),
      run: async (sql) => (await runStatements(sb, await splitStatements(sql, "Script"))).failed?.error ?? null,
      col: async (sql) => (await sb.query<{ v: string | null }>(sql)).rows.map((r) => r.v),
      schema: async () => JSON.stringify(canonicalSchema(await introspect(sb))),
    });
  });
}

const LEDGER = {
  schemaSql: `CREATE TABLE ledger (id BIGSERIAL PRIMARY KEY, amount INTEGER NOT NULL, settled BOOLEAN NOT NULL DEFAULT false);`,
  seedSql: `INSERT INTO ledger (amount) SELECT g * 7 + 1 FROM generate_series(1, 200) g;`,
  migrationSql: `ALTER TABLE ledger ALTER COLUMN amount TYPE NUMERIC(18,2) USING (amount::NUMERIC / 100.0);`,
};

test("the rollback of a type change keeps rows written after the cutover", async () => {
  await live(LEDGER, async ({ sb, patch, run, col, schema }) => {
    const before = await schema();
    const original = await col("SELECT amount::text AS v FROM ledger ORDER BY id");
    assert.equal(await run(patch.expandSql), null);
    assert.equal(await run(patch.contractSql), null);

    await sb.exec("INSERT INTO ledger (amount) VALUES (250.75)");
    await sb.exec("UPDATE ledger SET amount = 99.99 WHERE id = 1");

    assert.equal(await run(patch.rollbackSql), null, patch.rollbackSql);
    assert.equal(await schema(), before);
    assert.deepEqual(await col("SELECT amount::text AS v FROM ledger ORDER BY id"), ["9999", ...original.slice(1), "25075"]);
  });
});

test("a nullable column does not come back empty after the rollback", async () => {
  await live(
    {
      schemaSql: `CREATE TABLE hits (id BIGSERIAL PRIMARY KEY, total INTEGER);`,
      seedSql: `INSERT INTO hits (total) VALUES (1), (NULL), (3);`,
      migrationSql: `ALTER TABLE hits ALTER COLUMN total TYPE BIGINT;`,
    },
    async ({ sb, patch, run, col }) => {
      assert.equal(await run(patch.expandSql), null);
      assert.equal(await run(patch.contractSql), null);
      await sb.exec("INSERT INTO hits (total) VALUES (42)");
      await sb.exec("UPDATE hits SET total = 7 WHERE id = 1");
      assert.equal(await run(patch.rollbackSql), null, patch.rollbackSql);
      assert.deepEqual(await col("SELECT total::text AS v FROM hits ORDER BY id"), ["7", null, "3", "42"]);
    }
  );
});

test("a value the old type cannot hold stops the rollback, and the table keeps working", async () => {
  await live(
    {
      schemaSql: `CREATE TABLE hits (id BIGSERIAL PRIMARY KEY, total INTEGER NOT NULL);`,
      seedSql: `INSERT INTO hits (total) SELECT g FROM generate_series(1, 20) g;`,
      migrationSql: `ALTER TABLE hits ALTER COLUMN total TYPE NUMERIC(20,2); ALTER TABLE hits ADD CONSTRAINT hits_total_positive CHECK (total > 0);`,
    },
    async ({ sb, patch, run, col }) => {
      assert.equal(await run(patch.expandSql), null);
      assert.equal(await run(patch.contractSql), null);
      await sb.exec("INSERT INTO hits (total) VALUES (12.50)");
      assert.match((await run(patch.rollbackSql)) ?? "", /hits\.total: 1 row\(s\) written after the cutover cannot be converted back to integer without losing data \(for example 12\.50\)/);
      // Still on the new type with nothing lost or dropped, and every new write goes through.
      assert.deepEqual(await col("SELECT total::text AS v FROM hits WHERE id = 21"), ["12.50"]);
      assert.deepEqual(await col("SELECT conname::text AS v FROM pg_constraint WHERE contype = 'c' AND conrelid = 'hits'::regclass"), ["hits_total_positive"]);
      await sb.exec("INSERT INTO hits (total) VALUES (8), (9.99)");
      await sb.exec("UPDATE hits SET total = 0.5 WHERE id = 1");

      // Once the rows fit again, the same script finishes the job.
      await sb.exec("UPDATE hits SET total = round(total) WHERE total <> round(total)");
      await sb.exec("UPDATE hits SET total = 1 WHERE id = 1");
      assert.equal(await run(patch.rollbackSql), null);
      assert.deepEqual(await col("SELECT total::text AS v FROM hits WHERE id IN (1, 2, 21, 22, 23) ORDER BY id"), ["1", "2", "13", "8", "10"]);
    }
  );
});

test("without a way back from USING, the rollback runs until the first new write and never half-applies", async () => {
  const flag = {
    schemaSql: `CREATE TABLE users (id BIGSERIAL PRIMARY KEY, state TEXT NOT NULL);`,
    seedSql: `INSERT INTO users (state) SELECT CASE WHEN g % 3 = 0 THEN 'active' ELSE 'banned' END FROM generate_series(1, 30) g;`,
    migrationSql: `ALTER TABLE users ALTER COLUMN state TYPE INTEGER USING (CASE WHEN state = 'active' THEN 1 ELSE 0 END);`,
  };
  await live(flag, async ({ patch, run, col, schema }) => {
    const before = await schema();
    const original = await col("SELECT state AS v FROM users ORDER BY id");
    assert.equal(await run(patch.expandSql), null);
    assert.equal(await run(patch.contractSql), null);
    assert.equal(await run(patch.rollbackSql), null, patch.rollbackSql);
    assert.equal(await schema(), before);
    assert.deepEqual(await col("SELECT state AS v FROM users ORDER BY id"), original);
  });
  await live(flag, async ({ sb, plan, patch, run, col }) => {
    assert.equal(await run(patch.expandSql), null);
    assert.equal(await run(patch.contractSql), null);
    await sb.exec("INSERT INTO users (state) VALUES (1), (0)");
    assert.match((await run(patch.rollbackSql)) ?? "", /users\.state: 2 row\(s\) written after the cutover have no original value/);
    await sb.exec("INSERT INTO users (state) VALUES (0)");
    assert.match(plan.irreversible.join("\n"), /users\.state/);

    // The message says how to go on: fill the old column, run it again.
    await sb.exec("UPDATE users SET state_old = CASE WHEN state = 1 THEN 'active' ELSE 'banned' END WHERE state_old IS NULL");
    assert.equal(await run(patch.rollbackSql), null);
    assert.deepEqual(await col("SELECT state AS v FROM users WHERE id > 30 ORDER BY id"), ["active", "banned", "banned"]);
  });
});

test("rows can still be updated between the expand and contract phases", async () => {
  await live(LEDGER, async ({ sb, patch, run, col }) => {
    assert.equal(await run(patch.expandSql), null);
    await sb.exec("UPDATE ledger SET settled = true WHERE id = 5");
    await sb.exec("INSERT INTO ledger (amount) VALUES (12345)");
    assert.equal(await run(patch.contractSql), null, patch.contractSql);
    assert.deepEqual(await col("SELECT amount::text AS v FROM ledger WHERE id IN (5, 201) ORDER BY id"), ["0.36", "123.45"]);
  });
});

test("USING is followed by column, not by spelling", async () => {
  const cases = [
    { col: "date", def: "date TEXT NOT NULL", seed: "'2026-01-01'", type: "DATE USING date::date", later: "'2026-02-03'", back: "2026-02-03" },
    { col: "date", def: "date TEXT NOT NULL", seed: "'2026-01-01'", type: "DATE USING CAST(date AS date)", later: "'2026-02-03'", back: "2026-02-03" },
    { col: "time", def: "time TIMESTAMP NOT NULL", seed: "'2026-01-01 10:00'", type: "TIMESTAMPTZ USING time AT TIME ZONE 'UTC'", later: "'2026-02-03 04:05+00'", back: "2026-02-03 04:05:00" },
    { col: "total", def: "total INTEGER NOT NULL", seed: "5", type: "BIGINT USING t.total::bigint", later: "6", back: "6" },
    { col: '"Größe"', def: '"Größe" INTEGER NOT NULL', seed: "5", type: `NUMERIC USING ("Größe" / 10.0)`, later: "0.7", back: "7" },
  ];
  for (const c of cases) {
    await live(
      { schemaSql: `CREATE TABLE t (id BIGSERIAL PRIMARY KEY, ${c.def});`, seedSql: `INSERT INTO t (${c.col}) VALUES (${c.seed});`, migrationSql: `ALTER TABLE t ALTER COLUMN ${c.col} TYPE ${c.type};` },
      async ({ sb, plan, patch, run, col }) => {
        assert.deepEqual(plan.unresolved, [], c.type);
        assert.equal(await run(patch.expandSql), null, patch.expandSql);
        await sb.exec(`INSERT INTO t (${c.col}) VALUES (${c.seed})`);
        assert.equal(await run(patch.contractSql), null, patch.contractSql);
        const converted = await col(`SELECT ${c.col}::text AS v FROM t ORDER BY id`);
        assert.equal(converted[0], converted[1], c.type);

        // Converting text to a date depends on DateStyle, so that rollback stops at the first new row.
        const reversible = plan.cutovers[0].reversible;
        assert.equal(reversible, c.col !== "date");
        if (reversible) await sb.exec(`INSERT INTO t (${c.col}) VALUES (${c.later})`);
        assert.equal(await run(patch.rollbackSql), null, patch.rollbackSql);
        if (reversible) assert.deepEqual(await col(`SELECT ${c.col}::text AS v FROM t WHERE id = 3`), [c.back]);
      }
    );
  }
});

test("a USING expression that reads another column is left to the author, not half-handled", async () => {
  await live(
    {
      schemaSql: `CREATE TABLE lines (id BIGSERIAL PRIMARY KEY, qty INTEGER NOT NULL, rate NUMERIC NOT NULL DEFAULT 2);`,
      seedSql: `INSERT INTO lines (qty) VALUES (5);`,
      migrationSql: `ALTER TABLE lines ALTER COLUMN qty TYPE NUMERIC USING (qty * rate);`,
    },
    async ({ plan, patch }) => {
      assert.match(plan.unresolved.join("\n"), /cannot shadow-swap qty: its USING expression also reads rate/);
      assert.match(patch.expandSql, /ALTER TABLE lines ALTER COLUMN qty TYPE NUMERIC USING \(qty \* rate\);/);
      assert.doesNotMatch(patch.expandSql, /TRIGGER/);
    }
  );
});

test("narrowing a text column never cuts values: it stops before the first change, like ALTER would", async () => {
  const tickets = (seedSql: string, migrationSql: string) => ({
    schemaSql: `CREATE TABLE tickets (id BIGSERIAL PRIMARY KEY, subject VARCHAR(120) NOT NULL);`,
    seedSql,
    migrationSql,
  });
  const narrow = `ALTER TABLE tickets ALTER COLUMN subject TYPE VARCHAR(10);`;

  await live(tickets(`INSERT INTO tickets (subject) VALUES ('short'), ('far too long to fit');`, narrow), async ({ sb, patch, run, col, schema }) => {
    const before = await schema();
    // What PostgreSQL does with the migration as written.
    await assert.rejects(sb.exec(narrow), /value too long for type character varying\(10\)/);
    assert.match((await run(patch.expandSql)) ?? "", /tickets\.subject: 1 row\(s\) are longer than 10 characters/);
    assert.equal(await schema(), before);
    assert.deepEqual(await col("SELECT subject AS v FROM tickets ORDER BY id"), ["short", "far too long to fit"]);
  });

  await live(tickets(`INSERT INTO tickets (subject) VALUES ('short'), ('exactly 10'), ('pad        ');`, narrow), async ({ sb, patch, run, col }) => {
    assert.equal(await run(patch.expandSql), null, patch.expandSql);
    // A long value arriving mid-migration is refused, not shortened.
    await assert.rejects(sb.exec("INSERT INTO tickets (subject) VALUES ('far too long to fit')"), /value too long/);
    assert.equal(await run(patch.contractSql), null);
    assert.deepEqual(await col("SELECT subject AS v FROM tickets ORDER BY id"), ["short", "exactly 10", "pad       "]);
    assert.equal(await run(patch.rollbackSql), null);
  });

  // Cutting on purpose, spelled out in USING, is the author's decision and stays.
  await live(tickets(`INSERT INTO tickets (subject) VALUES ('far too long to fit');`, narrow.replace(";", " USING left(subject, 10);")), async ({ patch, run, col }) => {
    assert.equal(await run(patch.expandSql), null);
    assert.equal(await run(patch.contractSql), null);
    assert.deepEqual(await col("SELECT subject AS v FROM tickets"), ["far too lo"]);
  });
});
