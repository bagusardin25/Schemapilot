import { config } from "./config";
import { configuredProviders, coolingDown, parseRouting, PROVIDER_RING, redact, type ProviderName } from "./llm/providers";
import { registry } from "./orchestrator/registry";
import { Sandbox, sandboxStats } from "./sandbox/client";
import { splitStatements } from "./sql/parser";
import { reportStore } from "./store";

/**
 * Health snapshot for GET /api/health and the /architecture status widget. The PGlite check
 * boots a real sandbox (worker thread + WASM Postgres) and runs `select version()`; the result
 * is cached because a boot costs ~1–3 s and a few hundred MB while it lasts.
 */

export interface PgliteProbe {
  status: "ok" | "error" | "busy";
  version?: string;
  initMs?: number;
  checkedAt?: string;
  error?: string;
}

const FRESH_MS = 10 * 60_000;
/** Even `?deep=1` cannot boot sandboxes more often than this. */
const MIN_INTERVAL_MS = 30_000;

const g = globalThis as unknown as { __schemapilotHealth?: { last?: PgliteProbe; at?: number; inflight?: Promise<PgliteProbe> } };

export async function probePglite(force = false): Promise<PgliteProbe> {
  const st = (g.__schemapilotHealth ??= {});
  if (st.inflight) return st.inflight;
  const age = st.at ? Date.now() - st.at : Infinity;
  if (st.last && (age < MIN_INTERVAL_MS || (!force && age < FRESH_MS))) return st.last;
  // Never add a sandbox while audits already use every slot.
  if (registry().queue.active >= config.maxConcurrentAudits) return st.last ?? { status: "busy" };

  st.inflight = (async (): Promise<PgliteProbe> => {
    const t0 = performance.now();
    let sb: Sandbox | null = null;
    try {
      sb = await Sandbox.create({ timeoutMs: 30_000 });
      const res = await sb.query<{ version: string }>("select version() as version", [], { timeoutMs: 5_000 });
      const version = String(res.rows[0]?.version ?? "").split(/ on | \(/)[0];
      return { status: "ok", version, initMs: Math.round(performance.now() - t0), checkedAt: new Date().toISOString() };
    } catch (e) {
      return {
        status: "error",
        error: redact((e as Error)?.message ?? String(e)).slice(0, 200),
        initMs: Math.round(performance.now() - t0),
        checkedAt: new Date().toISOString(),
      };
    } finally {
      sb?.close();
    }
  })().then((r) => {
    st.last = r;
    st.at = Date.now();
    st.inflight = undefined;
    return r;
  });
  return st.inflight;
}

async function probeParser(): Promise<{ status: "ok" | "error"; ms: number; error?: string }> {
  const t0 = performance.now();
  try {
    await splitStatements("select 1;", "health");
    return { status: "ok", ms: Math.round(performance.now() - t0) };
  } catch (e) {
    return { status: "error", ms: Math.round(performance.now() - t0), error: (e as Error)?.message?.slice(0, 200) };
  }
}

export async function healthSnapshot(opts: { deep?: boolean } = {}) {
  const [pglite, parser] = await Promise.all([probePglite(opts.deep), probeParser()]);
  const { queue } = registry();
  const llm = config.llm;
  const configured = configuredProviders();
  const routing = parseRouting(llm.routing);
  const store = reportStore();
  const ok = pglite.status !== "error" && parser.status === "ok";
  return {
    ok,
    status: ok ? "ok" : "degraded",
    time: new Date().toISOString(),
    uptimeSec: Math.round(process.uptime()),
    node: process.version,
    pglite,
    parser,
    llm: {
      mode: llm.mode,
      active: configured.length > 0,
      providers: Object.fromEntries(
        PROVIDER_RING.map((name) => [
          name,
          {
            configured: configured.includes(name),
            fast: llm.models[name].fast,
            reasoning: llm.models[name].reasoning,
            /** Agents this provider answers first for. */
            leads: (Object.keys(routing) as (keyof typeof routing)[]).filter((role) => routing[role] === name),
          },
        ])
      ) as Record<ProviderName, { configured: boolean; fast: string; reasoning: string; leads: string[] }>,
      /** Lead provider per agent; the other configured providers back it up in ring order. */
      routing,
      ring: PROVIDER_RING,
      byok: llm.mode !== "off",
      deterministicFallback: true,
      /** Providers or models the server's keys recently failed on hard; audits skip them until `retryInSec` is up. */
      resting: coolingDown().map((c) => ({ ...c, why: redact(c.why) })),
    },
    store: { kind: store.kind },
    queue: { active: queue.active, queued: queue.queued, maxConcurrent: config.maxConcurrentAudits, maxQueued: config.maxQueuedAudits },
    sandboxes: { ...sandboxStats },
    limits: {
      checksPerHourPerIp: config.checksPerHour,
      auditsPerHourPerIp: config.rateLimitPerHour,
      byokAuditsPerHourPerIp: config.byokRateLimitPerHour,
      maxInputBytes: config.maxInputBytes,
      maxWorkloadQueries: config.maxWorkloadQueries,
      maxIterations: config.maxIterations,
      writeBudgetPct: config.gates.writeBudgetPct,
      auditTimeoutSec: Math.round(config.auditTimeoutMs / 1000),
    },
  };
}
