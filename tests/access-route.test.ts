import assert from "node:assert/strict";
import { test } from "node:test";
import type { CheckStreamEvent } from "../src/lib/checks";

// Read when the server's configuration loads, so the route is imported only after this.
process.env.SP_LLM_MODE = "off";
const route = () => import("../src/app/api/checks/route");
const queue = async () => (await import("../src/server/orchestrator/registry")).registry().queue;

const post = async (body: unknown, signal?: AbortSignal) =>
  (await route()).POST(new Request("http://localhost/api/checks", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal }));

test("a sample streams every stage in order and ends with the report", { timeout: 90_000 }, async () => {
  const res = await post({ sample: "clinic-bookings" });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
  const events = (await res.text())
    .split("\n\n")
    .filter((f) => f.startsWith("data: "))
    .map((f) => JSON.parse(f.slice(6)) as CheckStreamEvent);
  assert.equal(events[0].type, "accepted");
  assert.deepEqual(events.flatMap((e) => (e.type === "stage" ? [e.stage] : [])), ["read", "rebuild", "populate", "break_in", "judge", "repair", "prove"]);
  const last = events.at(-1)!;
  assert.ok(last.type === "done");
  assert.equal(last.report.status, "fixed");
  assert.equal(last.report.title, "Clinic bookings");
  assert.ok(last.report.activity.some((n) => n.agent === "Intruder"));
});

test("leaving in the middle stops the check and frees its sandbox", { timeout: 60_000 }, async () => {
  const ctrl = new AbortController();
  const res = await post({ sample: "online-shop" }, ctrl.signal);
  const reader = res.body!.getReader();
  await reader.read();
  const q = await queue();
  while (q.active === 0) await new Promise((r) => setTimeout(r, 20));
  ctrl.abort();
  const until = Date.now() + 40_000;
  while (q.active > 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
  assert.equal(q.active, 0);
});
