import assert from "node:assert/strict";
import test from "node:test";
import { comparePaths, parsePrUrl, roleOf, stripDownSection } from "../src/server/github";
import { clientIp, readJson } from "../src/server/http";

test("parsePrUrl accepts standard PR URLs and rejects empty or traversal repo names", () => {
  assert.deepEqual(parsePrUrl("https://github.com/bagusardin25/schemapilot-demo-migrations1/pull/2"), {
    owner: "bagusardin25",
    repo: "schemapilot-demo-migrations1",
    number: 2,
  });
  assert.deepEqual(parsePrUrl("https://github.com/acme/app.git/pull/14/files"), {
    owner: "acme",
    repo: "app",
    number: 14,
  });
  assert.equal(parsePrUrl("https://github.com/acme/.git/pull/1"), null);
  assert.equal(parsePrUrl("https://github.com/acme/../pull/1"), null);
  assert.equal(parsePrUrl("https://gitlab.com/acme/app/pull/1"), null);
});

test("roleOf ignores down migrations, Flyway undo, Sqitch revert and seed files", () => {
  assert.equal(roleOf("db/migrations/001_init.sql"), "migration");
  assert.equal(roleOf("db/migrations/V10__add_idx.sql"), "migration");
  assert.equal(roleOf("db/migrations/U10__undo_idx.sql"), "ignored");
  assert.equal(roleOf("sqitch/revert/add_orders.sql"), "ignored");
  assert.equal(roleOf("db/migrations/001_init.down.sql"), "ignored");
  assert.equal(roleOf("db/seed.sql"), "ignored");
  assert.equal(roleOf("db/seeds/01_demo.sql"), "ignored");
  assert.equal(roleOf("db/schema.sql"), "schema");
  assert.equal(roleOf("queries/dashboard.sql"), "workload");
});

test("stripDownSection removes Goose and dbmate inline down sections", () => {
  const goose = `-- +goose Up\nCREATE TABLE a (id INT);\n-- +goose Down\nDROP TABLE a;\n`;
  assert.equal(stripDownSection(goose), "-- +goose Up\nCREATE TABLE a (id INT);");

  const dbmate = `-- migrate:up\nALTER TABLE a ADD COLUMN b TEXT;\n-- migrate:down\nALTER TABLE a DROP COLUMN b;\n`;
  assert.equal(stripDownSection(dbmate), "-- migrate:up\nALTER TABLE a ADD COLUMN b TEXT;");

  const plain = `CREATE INDEX idx_a ON a (id);`;
  assert.equal(stripDownSection(plain), plain);
});

test("comparePaths sorts numbered migrations naturally (V2 before V10)", () => {
  const files = ["db/V10__ten.sql", "db/V2__two.sql", "db/V1__one.sql"];
  files.sort(comparePaths);
  assert.deepEqual(files, ["db/V1__one.sql", "db/V2__two.sql", "db/V10__ten.sql"]);
});

test("clientIp prefers Vercel edge headers over client-spoofable x-forwarded-for on Vercel", () => {
  const prev = process.env.VERCEL;
  try {
    process.env.VERCEL = "1";
    const req = new Request("https://example.com/api/audits", {
      headers: {
        "x-forwarded-for": "1.2.3.4, 5.6.7.8",
        "x-vercel-forwarded-for": "203.0.113.42",
      },
    });
    assert.equal(clientIp(req), "203.0.113.42");
  } finally {
    if (prev === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = prev;
  }
});

test("readJson rejects non-JSON Content-Type with 415 and accepts application/json", async () => {
  const bad = new Request("https://example.com/api/audits", {
    method: "POST",
    headers: { "content-type": "text/plain" },
    body: '{"ok":true}',
  });
  const badRes = await readJson(bad, 1024);
  assert.equal(badRes.ok, false);
  if (!badRes.ok) assert.equal(badRes.response.status, 415);

  const ok = new Request("https://example.com/api/audits", {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8" },
    body: '{"ok":true}',
  });
  const okRes = await readJson(ok, 1024);
  assert.equal(okRes.ok, true);
  if (okRes.ok) assert.deepEqual(okRes.value, { ok: true });
});
