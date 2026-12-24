import assert from "node:assert/strict";
import test from "node:test";
import { comparePaths, stripDownSection } from "../src/server/github";
import { clientIp, readJson } from "../src/server/http";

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
    const req = new Request("https://example.com/api/checks", {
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
  const bad = new Request("https://example.com/api/checks", {
    method: "POST",
    headers: { "content-type": "text/plain" },
    body: '{"ok":true}',
  });
  const badRes = await readJson(bad, 1024);
  assert.equal(badRes.ok, false);
  if (!badRes.ok) assert.equal(badRes.response.status, 415);

  const ok = new Request("https://example.com/api/checks", {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8" },
    body: '{"ok":true}',
  });
  const okRes = await readJson(ok, 1024);
  assert.equal(okRes.ok, true);
  if (okRes.ok) assert.deepEqual(okRes.value, { ok: true });
});
