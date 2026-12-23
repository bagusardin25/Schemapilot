import assert from "node:assert/strict";
import { test } from "node:test";
import { MockLanguageModelV4 } from "ai/test";
import { z } from "zod";
import { agentCall } from "../src/server/agents/common";
import { fillPlaceholders } from "../src/server/agents/synthesizer";
import {
  coolingDown,
  detectByokProvider,
  generateStructured,
  LlmUnavailableError,
  modelChain,
  parseRouting,
  PROVIDER_RING,
  providerModels,
  redact,
  resetCooldowns,
  type LlmContext,
  type ProviderName,
} from "../src/server/llm/providers";

/** The provider layer, exercised with mock models (no network, no keys). */

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 20, text: 20, reasoning: undefined },
};

const answers = (obj: unknown) =>
  new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [{ type: "text", text: JSON.stringify(obj) }],
      finishReason: { unified: "stop", raw: undefined },
      usage,
      warnings: [],
    }),
  });

const fails = (statusCode: number) =>
  new MockLanguageModelV4({
    doGenerate: async () => {
      throw Object.assign(new Error(`provider said ${statusCode}`), { statusCode });
    },
  });

function context(models: Partial<Record<ProviderName, MockLanguageModelV4>>, routing = ""): LlmContext {
  const providers = PROVIDER_RING.filter((name) => models[name]).map((name) => ({
    name,
    fast: { provider: name, modelId: `${name}-fast`, model: models[name]! },
    reasoning: { provider: name, modelId: `${name}-reasoning`, model: models[name]! },
  }));
  return { enabled: providers.length > 0, byok: null, providers, routing: parseRouting(routing), down: new Map() };
}

const Schema = z.object({ answer: z.string() });
const request = { tier: "fast" as const, schema: Schema, name: "Answer", instructions: "Answer.", prompt: "Say something." };
const ids = (ctx: LlmContext, ...args: Parameters<typeof modelChain> extends [unknown, ...infer R] ? R : never) => modelChain(ctx, ...args).map((m) => m.modelId);

test("every agent has a lead provider and the other two back it up in ring order", () => {
  const ctx = context({ google: answers({}), openai: answers({}), deepseek: answers({}) });
  assert.deepEqual(ids(ctx, "fast", "profiler"), ["google-fast", "openai-fast", "deepseek-fast"]);
  assert.deepEqual(ids(ctx, "fast", "seeder"), ["deepseek-fast", "google-fast", "openai-fast"]);
  assert.deepEqual(ids(ctx, "fast", "lock_auditor"), ["openai-fast", "deepseek-fast", "google-fast"]);
  assert.deepEqual(ids(ctx, "reasoning", "optimizer"), ["openai-reasoning", "deepseek-reasoning", "google-reasoning"]);
  assert.deepEqual(ids(ctx, "fast", "synthesizer"), ["deepseek-fast", "google-fast", "openai-fast"]);
});

test("Anthropic leads the seeder and the synthesizer, and DeepSeek leads no agent", () => {
  const ctx = context({ google: answers({}), openai: answers({}), anthropic: answers({}), deepseek: answers({}) });
  assert.deepEqual(ids(ctx, "fast", "seeder"), ["anthropic-fast", "deepseek-fast", "google-fast", "openai-fast"]);
  assert.deepEqual(ids(ctx, "fast", "synthesizer")[0], "anthropic-fast");
  assert.deepEqual(ids(ctx, "reasoning", "optimizer", 1)[0], "anthropic-reasoning");
  assert.ok(Object.values(ctx.routing).every((lead) => lead !== "deepseek"));
  assert.equal(parseRouting("seeder=claude").seeder, "anthropic");
});

test("each optimizer iteration is led by the next provider in the ring", () => {
  const ctx = context({ google: answers({}), openai: answers({}), deepseek: answers({}) });
  assert.equal(ids(ctx, "reasoning", "optimizer", 0)[0], "openai-reasoning");
  assert.equal(ids(ctx, "reasoning", "optimizer", 1)[0], "deepseek-reasoning");
  assert.equal(ids(ctx, "reasoning", "optimizer", 2)[0], "google-reasoning");
  assert.equal(ids(ctx, "reasoning", "optimizer", 3)[0], "openai-reasoning");
});

test("a lead without a key hands its agents to the next configured provider", () => {
  const ctx = context({ google: answers({}), deepseek: answers({}) });
  assert.deepEqual(ids(ctx, "reasoning", "lock_auditor"), ["deepseek-reasoning", "google-reasoning"]);
  const single = context({ openai: answers({}) });
  assert.deepEqual(ids(single, "fast", "seeder", 2), ["openai-fast"]);
});

test("SP_LLM_ROUTING overrides the lead per agent and ignores nonsense", () => {
  const routing = parseRouting("optimizer=deepseek, seeder=gemini, bogus=openai, profiler=nobody");
  assert.equal(routing.optimizer, "deepseek");
  assert.equal(routing.seeder, "google");
  assert.equal(routing.profiler, "google");
  const ctx = context({ google: answers({}), openai: answers({}), deepseek: answers({}) }, "optimizer=deepseek");
  assert.equal(ids(ctx, "reasoning", "optimizer")[0], "deepseek-reasoning");
});

test("when the lead fails, a backup answers and the dead provider is skipped for the rest of the audit", async () => {
  const google = fails(401);
  const openai = answers({ answer: "from openai" });
  const ctx = context({ google, openai, deepseek: answers({ answer: "from deepseek" }) });

  const first = await generateStructured(ctx, { ...request, role: "profiler" });
  assert.equal(first.output.answer, "from openai");
  assert.equal(first.provider, "openai");
  assert.equal(first.fallback, true);
  assert.match(first.errors[0], /^google-fast: HTTP 401/);
  assert.ok(ctx.down.has("google"));

  const second = await generateStructured(ctx, { ...request, role: "profiler" });
  assert.equal(second.provider, "openai");
  assert.equal(second.fallback, false, "the dead lead is not tried again, so nothing failed this time");
  assert.equal(google.doGenerateCalls.length, 1);
});

test("an answer the agent rejects is handed to the next provider, and its tokens still count", async () => {
  const ctx = context({ google: answers({ answer: "wrong" }), openai: answers({ answer: "right" }), deepseek: answers({ answer: "unused" }) });
  const res = await generateStructured(ctx, {
    ...request,
    role: "profiler",
    // By convention a string is a rejection reason, so accepted values are never bare strings.
    accept: (out) => (out.answer === "right" ? { text: out.answer.toUpperCase() } : `"${out.answer}" is not grounded`),
  });
  assert.deepEqual(res.output, { text: "RIGHT" });
  assert.equal(res.provider, "openai");
  assert.equal(res.tokens, 60, "30 tokens for the rejected answer + 30 for the accepted one");
  assert.match(res.errors[0], /google-fast: answer rejected/);
  assert.equal(ctx.down.size, 0, "a rejected answer does not mark the provider as down");
});

test("the deterministic engine answers only after every provider had its turn", async () => {
  const models = { google: answers({ answer: "a" }), openai: fails(503), deepseek: answers({ answer: "b" }) };
  const ctx = context(models);
  const run = await agentCall(
    ctx,
    { ...request, role: "seeder" },
    () => "never good enough",
    () => "deterministic answer"
  );
  assert.equal(run.value, "deterministic answer");
  assert.equal(run.author, "deterministic");
  assert.equal(run.fallback, true);
  assert.equal(run.tokens, 60);
  assert.equal(models.google.doGenerateCalls.length + models.openai.doGenerateCalls.length + models.deepseek.doGenerateCalls.length, 3);
  await assert.rejects(generateStructured(context({}), request), LlmUnavailableError);
});

/** A quota error the way the SDK surfaces it once its retries ran out: wrapped, status inside. */
const outOfQuota = () =>
  new MockLanguageModelV4({
    doGenerate: async () => {
      throw Object.assign(new Error("Failed after 2 attempts. Last error: You exceeded your current quota"), {
        lastError: Object.assign(new Error("You exceeded your current quota"), { statusCode: 429 }),
      });
    },
  });

/** A context whose providers have separate fast and reasoning models. */
function tiered(
  models: Partial<Record<ProviderName, { fast: MockLanguageModelV4; reasoning: MockLanguageModelV4 }>>,
  byok: ProviderName | null = null,
  routing = "optimizer=google"
): LlmContext {
  const providers = PROVIDER_RING.filter((name) => models[name]).map((name) => ({
    name,
    fast: { provider: name, modelId: `${name}-fast`, model: models[name]!.fast },
    reasoning: { provider: name, modelId: `${name}-reasoning`, model: models[name]!.reasoning },
  }));
  return { enabled: true, byok, providers, routing: parseRouting(routing), down: new Map() };
}

test("a model out of quota is skipped on its own: the provider's other model keeps working", async () => {
  resetCooldowns();
  const google = { fast: answers({ answer: "gemini fast" }), reasoning: outOfQuota() };
  const openai = { fast: answers({ answer: "openai fast" }), reasoning: answers({ answer: "openai reasoning" }) };
  const ctx = tiered({ google, openai });

  // Here the optimizer is routed to Google's reasoning model; it has no quota, so OpenAI's answers.
  const first = await generateStructured(ctx, { ...request, tier: "reasoning", role: "optimizer" });
  assert.equal(first.model, "openai-reasoning");
  assert.match(first.errors[0], /^google-reasoning: HTTP 429/);
  assert.deepEqual([...ctx.down.keys()], ["google:google-reasoning"], "the model is out, the provider is not");

  // Google's fast model still leads the profiler.
  const profile = await generateStructured(ctx, { ...request, role: "profiler" });
  assert.equal(profile.model, "google-fast");

  // The next reasoning call does not pay for the dead model again, and says its lead was skipped.
  const second = await generateStructured(ctx, { ...request, tier: "reasoning", role: "optimizer" });
  assert.equal(second.model, "openai-reasoning");
  assert.equal(second.fallback, false);
  assert.match(second.leadSkipped ?? "", /^google-reasoning: HTTP 429/);
  assert.equal(google.reasoning.doGenerateCalls.length, 1);
  // Reasoning models of the other providers come first; Google's fast model is the last resort.
  assert.deepEqual(ids(ctx, "reasoning", "optimizer"), ["openai-reasoning", "google-fast"]);
});

test("with a single provider, its fast model stands in for a reasoning model without quota", async () => {
  resetCooldowns();
  const google = { fast: answers({ answer: "gemini fast" }), reasoning: outOfQuota() };
  const ctx = tiered({ google }, "google");
  const res = await generateStructured(ctx, { ...request, tier: "reasoning", role: "optimizer" });
  assert.equal(res.model, "google-fast");
  assert.equal(res.fallback, true);
  assert.deepEqual(coolingDown(), [], "a visitor's key is never remembered against the server");
});

test("the server remembers a dead model for a while, so the next audit skips it", async () => {
  resetCooldowns();
  const google = { fast: answers({ answer: "gemini fast" }), reasoning: outOfQuota() };
  const openai = { fast: answers({ answer: "openai fast" }), reasoning: answers({ answer: "openai reasoning" }) };
  await generateStructured(tiered({ google, openai }), { ...request, tier: "reasoning", role: "optimizer" });
  const resting = coolingDown();
  assert.equal(resting.length, 1);
  assert.equal(resting[0].target, "google:google-reasoning");
  assert.ok(resting[0].retryInSec > 60 && resting[0].retryInSec <= 600);
  resetCooldowns();
  assert.deepEqual(coolingDown(), []);
});

test("both Gemini key formats are accepted, and neither survives redaction", () => {
  const classic = `AIza${"b".repeat(35)}`;
  const dotted = `AQ.${"Ab8_-".repeat(10)}`;
  assert.equal(detectByokProvider(dotted), "google");
  assert.equal(detectByokProvider(dotted, "gemini"), "google");
  assert.equal(detectByokProvider(dotted, "openai"), null);
  assert.equal(detectByokProvider("AQ.short"), null);
  const leaked = redact(`request failed for key ${classic} and ${dotted} and sk-${"a".repeat(32)}`);
  assert.equal(leaked, "request failed for key [redacted] and [redacted] and [redacted]");
});

test("an sk- key needs the provider named to be taken as DeepSeek", () => {
  const sk = `sk-${"a".repeat(32)}`;
  const gemini = `AIza${"b".repeat(35)}`;
  assert.equal(detectByokProvider(sk), "openai");
  assert.equal(detectByokProvider(sk, "deepseek"), "deepseek");
  assert.equal(detectByokProvider(sk, "openai"), "openai");
  assert.equal(detectByokProvider(gemini), "google");
  assert.equal(detectByokProvider(gemini, "gemini"), "google");
  assert.equal(detectByokProvider(gemini, "deepseek"), null);
  assert.equal(detectByokProvider(sk, "somebody-else"), null);
  assert.equal(detectByokProvider(`sk-${"a".repeat(400)}`), null, "absurdly long keys are refused");
});

test("an Anthropic key is recognised by its own prefix and never taken for an OpenAI key", () => {
  const key = `sk-ant-api03-${"a".repeat(80)}`;
  assert.equal(detectByokProvider(key), "anthropic");
  assert.equal(detectByokProvider(key, "anthropic"), "anthropic");
  assert.equal(detectByokProvider(key, "openai"), null);
  assert.equal(detectByokProvider(`sk-${"a".repeat(32)}`, "anthropic"), null);
  assert.equal(redact(`x-api-key ${key} refused`), "x-api-key [redacted] refused");
});

test("a Claude call is sent the way the current models accept it", async () => {
  const realFetch = globalThis.fetch;
  const realBase = process.env.ANTHROPIC_BASE_URL;
  // Set by other tools on some machines, without the /v1 the SDK needs.
  process.env.ANTHROPIC_BASE_URL = "https://elsewhere.example";
  const sent: { url: string; body: Record<string, any>; headers: Headers }[] = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    sent.push({ url: String(input), body: JSON.parse(String(init?.body)), headers: new Headers(init?.headers) });
    return Response.json({
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "claude-haiku-5-5",
      content: [{ type: "text", text: JSON.stringify({ answer: "ok" }) }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 5 },
    });
  }) as typeof fetch;
  try {
    const key = `sk-ant-api03-${"a".repeat(80)}`;
    // The deterministic test environment switches the server's LLMs off; a context is built by hand.
    const provider = providerModels("anthropic", key);
    const res = await generateStructured({ enabled: true, byok: "anthropic", providers: [provider], routing: parseRouting(""), down: new Map() }, { ...request, tier: "reasoning", role: "optimizer" });
    assert.deepEqual(res.output, { answer: "ok" });
    assert.equal(res.model, "claude-haiku-5-5");
    const [call] = sent;
    assert.equal(call.url, "https://api.anthropic.com/v1/messages");
    assert.equal(call.headers.get("x-api-key"), key);
    assert.equal(call.body.output_config.effort, "low");
    assert.equal(call.body.output_config.format.type, "json_schema");
    assert.ok(call.body.max_tokens >= 16_000);
    // Current Claude models answer these with an HTTP 400, so none may be sent.
    for (const field of ["temperature", "top_p", "top_k", "tool_choice"]) assert.equal(field in call.body, false, field);
    assert.notEqual(call.body.thinking?.type, "disabled");
  } finally {
    globalThis.fetch = realFetch;
    if (realBase === undefined) delete process.env.ANTHROPIC_BASE_URL;
    else process.env.ANTHROPIC_BASE_URL = realBase;
  }
});

test("an account without credit is rested, so the next audits do not call it again", async () => {
  for (const [status, message] of [[402, "Insufficient Balance"], [400, "Your credit balance is too low to access the Anthropic API."]] as const) {
    resetCooldowns();
    const broke = new MockLanguageModelV4({
      doGenerate: async () => {
        throw Object.assign(new Error(message), { statusCode: status });
      },
    });
    const ctx = context({ anthropic: broke, google: answers({ answer: "ok" }) });
    const res = await generateStructured(ctx, { ...request, role: "seeder" });
    assert.equal(res.model, "google-fast");
    assert.ok(ctx.down.has("anthropic"), `HTTP ${status}`);
    assert.deepEqual(coolingDown().map((r) => r.target), ["anthropic"]);
  }
  resetCooldowns();
});

test("the synthesizer may name SQL types and versions but not invent measurements", () => {
  const values = { SPEEDUP: "16.2x" };
  assert.equal(
    fillPlaceholders("Gate 3 measured {{SPEEDUP}} after amount became NUMERIC(18,2) on PostgreSQL 16 with lock_timeout = '2s'.", values),
    "Gate 3 measured 16.2x after amount became NUMERIC(18,2) on PostgreSQL 16 with lock_timeout = '2s'."
  );
  assert.deepEqual(fillPlaceholders("The read is 40 times faster.", values), { error: 'contains a number written by the model ("40")' });
  assert.deepEqual(fillPlaceholders("It took {{MINUTES}}.", values), { error: "unknown placeholder(s): MINUTES" });
});

test("a schema error mentioning lock_timeout does not trip a provider cooldown", async () => {
  resetCooldowns();
  const badSchema = new MockLanguageModelV4({
    doGenerate: async () => {
      throw Object.assign(new Error("Could not parse JSON containing SET lock_timeout = '2s'"), { name: "AI_NoObjectGeneratedError" });
    },
  });
  const ctx = context({ google: badSchema, openai: answers({ answer: "backup ok" }) });
  const res = await generateStructured(ctx, { ...request, role: "profiler" });
  assert.equal(res.model, "openai-fast");
  assert.equal(res.fallback, true);
  assert.equal(ctx.down.size, 0, "schema validation errors must not mark the provider or model down");
  assert.deepEqual(coolingDown(), []);
});

test("redact scrubs GitHub tokens in addition to LLM keys", () => {
  const ghp = `ghp_${"x".repeat(36)}`;
  const pat = `github_pat_${"y".repeat(32)}`;
  assert.equal(redact(`auth failed: ${ghp} and ${pat}`), "auth failed: [redacted] and [redacted]");
});
