"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { Braces, Cpu, Database, Layers, RefreshCw } from "lucide-react";
import { cn } from "@/lib/utils";

const PROVIDER_IDS = ["google", "openai", "anthropic", "deepseek"] as const;
type ProviderId = (typeof PROVIDER_IDS)[number];
const PROVIDER_NAMES: Record<ProviderId, string> = { google: "Gemini", openai: "OpenAI", anthropic: "Anthropic", deepseek: "DeepSeek" };

/** The subset of GET /api/health this panel renders. */
interface HealthSnapshot {
  ok: boolean;
  status: "ok" | "degraded";
  time: string;
  uptimeSec: number;
  node: string;
  pglite: { status: "ok" | "error" | "busy"; version?: string; initMs?: number; error?: string; checkedAt?: string };
  parser: { status: "ok" | "error"; ms: number; error?: string };
  llm: {
    mode: "auto" | "off";
    active: boolean;
    providers: Record<ProviderId, { configured: boolean; fast: string; reasoning: string; leads: string[] }>;
    byok: boolean;
    /** Providers or models the server's keys failed on hard and audits are skipping for now. */
    resting?: { target: string; why: string; retryInSec: number }[];
  };
  queue: { active: number; queued: number; maxConcurrent: number; maxQueued: number };
  limits: {
    checksPerHourPerIp: number;
    auditsPerHourPerIp: number;
    maxIterations: number;
    auditTimeoutSec: number;
  };
}

type Load = { kind: "loading" } | { kind: "ready"; data: HealthSnapshot; at: Date } | { kind: "unreachable"; message: string };

const POLL_MS = 15_000;

function Dot({ tone }: { tone: "ok" | "bad" | "amber" | "neutral" }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-block h-2 w-2 shrink-0 rounded-full",
        tone === "ok" && "bg-ok-solid",
        tone === "bad" && "bg-bad-solid",
        tone === "amber" && "bg-amber",
        tone === "neutral" && "bg-fg-subtle"
      )}
    />
  );
}

function Tile({
  icon: Icon,
  label,
  tone,
  value,
  detail,
}: {
  icon: React.ComponentType<{ className?: string; "aria-hidden"?: boolean | "true" }>;
  label: string;
  tone: "ok" | "bad" | "amber" | "neutral";
  value: string;
  detail: React.ReactNode;
}) {
  return (
    <div className="min-w-0 rounded-lg border border-line bg-sunken p-4">
      <dt className="flex items-center gap-2 text-xs text-fg-subtle">
        <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span>{label}</span>
      </dt>
      <dd className="mt-2 flex items-center gap-2 text-sm font-medium text-fg">
        <Dot tone={tone} />
        <span className="min-w-0 truncate">{value}</span>
      </dd>
      <dd className="mt-1.5 text-xs leading-relaxed break-words text-fg-muted">{detail}</dd>
    </div>
  );
}

/**
 * Live status of this deployment, read from GET /api/health: the PGlite sandbox probe (a real
 * worker-thread boot + `select version()`), the SQL parser, which LLM providers are configured,
 * the audit queue and the limits in force. Polls while the tab is visible; "Re-probe" boots a
 * fresh sandbox (the server allows that at most every 30 s).
 */
export function LiveHealthPanel() {
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [probing, setProbing] = useState(false);
  const inflight = useRef<AbortController | null>(null);

  const fetchHealth = useCallback(async (deep: boolean) => {
    inflight.current?.abort();
    const ctrl = new AbortController();
    inflight.current = ctrl;
    if (deep) setProbing(true);
    try {
      const res = await fetch(`/api/health${deep ? "?deep=1" : ""}`, { cache: "no-store", signal: ctrl.signal });
      // 503 still carries the snapshot (status "degraded").
      const data = (await res.json()) as HealthSnapshot;
      if (!data || typeof data !== "object" || !("pglite" in data)) throw new Error(`HTTP ${res.status}`);
      setLoad({ kind: "ready", data, at: new Date() });
    } catch (e) {
      if (ctrl.signal.aborted) return;
      setLoad({ kind: "unreachable", message: (e as Error)?.message || "request failed" });
    } finally {
      if (inflight.current === ctrl) {
        inflight.current = null;
        setProbing(false);
      }
    }
  }, []);

  useEffect(() => {
    void fetchHealth(false);
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible" && !inflight.current) void fetchHealth(false);
    }, POLL_MS);
    return () => {
      window.clearInterval(timer);
      inflight.current?.abort();
    };
  }, [fetchHealth]);

  const data = load.kind === "ready" ? load.data : null;
  const chip =
    load.kind === "loading"
      ? { tone: "tone-neutral", text: "Checking…" }
      : load.kind === "unreachable"
        ? { tone: "tone-bad", text: "Unreachable" }
        : data?.ok
          ? { tone: "tone-ok", text: "Operational" }
          : { tone: "tone-bad", text: "Degraded" };

  const pg = data?.pglite;
  const providers = data?.llm.providers;
  const configured = providers ? PROVIDER_IDS.filter((p) => providers[p]?.configured) : [];
  /** "Gemini leads profiler, optimizer" for each configured provider that leads an agent. */
  const leadSummary = providers
    ? configured
        .map((p) => ({ p, leads: providers[p].leads.filter((a) => a === "cartographer" || a === "repairer") }))
        .filter((x) => x.leads.length)
        .map((x) => `${PROVIDER_NAMES[x.p]} leads the ${x.leads.join(" and the ")}`)
        .join(" · ")
    : "";
  /** "gemini-4-neon resting for 8 min" for what the server's keys cannot use right now. */
  const restingSummary = (data?.llm.resting ?? [])
    .map((r) => `${r.target.split(":").pop()} resting for ${Math.max(1, Math.ceil(r.retryInSec / 60))} min`)
    .join(" · ");

  return (
    <section aria-labelledby="live-health-heading" >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <h2 id="live-health-heading" className="display-serif scroll-mt-24 text-[1.75rem] sm:text-[2rem]">
            Live status
          </h2>
          <span
            role="status"
            aria-live="polite"
            className={cn("badge", chip.tone !== "tone-neutral" && "tinted", chip.tone)}
          >
            {chip.text}
          </span>
        </div>
        <div className="flex items-center gap-3">
          {load.kind === "ready" ? (
            <span className="font-mono-code text-[11px] text-fg-subtle">
              GET /api/health · {load.at.toLocaleTimeString("en-GB")}
            </span>
          ) : null}
          <button
            type="button"
            onClick={() => void fetchHealth(true)}
            disabled={probing}
            className="btn-secondary min-h-9 gap-1.5 px-3 py-1.5 text-[13px] disabled:cursor-wait disabled:opacity-60"
          >
            <RefreshCw className={cn("h-3.5 w-3.5", probing && "animate-spin motion-reduce:animate-none")} aria-hidden="true" />
            <span>{probing ? "Booting a sandbox…" : "Probe again"}</span>
          </button>
        </div>
      </div>

      {load.kind === "unreachable" ? (
        <p className="mt-4 text-xs text-bad">The health endpoint did not answer ({load.message}).</p>
      ) : null}

      <dl className="mt-5 grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Tile
          icon={Database}
          label="PGlite sandbox"
          tone={!pg ? "neutral" : pg.status === "ok" ? "ok" : pg.status === "busy" ? "amber" : "bad"}
          value={!pg ? "Probing…" : pg.status === "ok" ? (pg.version ?? "Ready") : pg.status === "busy" ? "All slots busy" : "Boot failed"}
          detail={
            !pg
              ? "Booting a worker thread + WASM Postgres and running select version()."
              : pg.status === "ok"
                ? `Worker boot + select version(): ${pg.initMs?.toLocaleString("en-US") ?? "?"} ms${pg.checkedAt ? ` · probed ${new Date(pg.checkedAt).toLocaleTimeString("en-GB")}` : ""}`
                : pg.status === "busy"
                  ? "Every sandbox is running a check; the probe waits for a free one."
                  : (pg.error ?? "The sandbox did not start.")
          }
        />
        <Tile
          icon={Braces}
          label="SQL parser"
          tone={!data ? "neutral" : data.parser.status === "ok" ? "ok" : "bad"}
          value={!data ? "…" : data.parser.status === "ok" ? "libpg-query ready" : "Parser error"}
          detail={!data ? "PostgreSQL's own grammar, used to refuse anything that is not an access rule." : data.parser.status === "ok" ? `Parse check ${data.parser.ms} ms` : (data.parser.error ?? "")}
        />
        <Tile
          icon={Cpu}
          label="LLM providers"
          tone={!data ? "neutral" : data.llm.active ? "ok" : "amber"}
          value={
            !data
              ? "…"
              : data.llm.mode === "off"
                ? "Rule engine only"
                : data.llm.active
                  ? configured.map((p) => PROVIDER_NAMES[p]).join(" + ")
                  : "Rule engine only"
          }
          detail={
            !data || !providers
              ? "The providers stand in for each other, and the rule engine stands in for all of them."
              : data.llm.active
                ? `${leadSummary || `${configured.length} provider${configured.length === 1 ? "" : "s"} configured`} · the others stand in${restingSummary ? ` · ${restingSummary}` : ""}`
                : "No model is configured, so the rule engine judges and repairs."
          }
        />
        <Tile
          icon={Layers}
          label="Queue"
          tone={!data ? "neutral" : data.queue.queued > 0 ? "amber" : "ok"}
          value={!data ? "…" : `${data.queue.active}/${data.queue.maxConcurrent} running · ${data.queue.queued} queued`}
          detail={
            !data
              ? "Concurrent sandboxes are capped; the rest wait in a bounded queue."
              : `Up to ${data.queue.maxQueued} can wait · ${data.node} · up ${Math.floor(data.uptimeSec / 60)} min`
          }
        />
      </dl>

    </section>
  );
}
