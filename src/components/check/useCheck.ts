"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ActivityNote, CheckReport, CheckRequest, CheckSource, CheckStreamEvent, RunStage } from "@/lib/checks";
import { saveLocalCheck } from "@/lib/local-checks";
import type { GateResult } from "@/server/access/types";

/**
 * Runs one check: POST /api/checks and fold its events into what the page shows. The check lives
 * exactly as long as that request, so stopping it here stops it on the server.
 */

export interface CheckState {
  phase: "idle" | "running" | "done" | "failed";
  request: CheckRequest | null;
  title: string;
  stage: RunStage | null;
  /** Place in the queue while every sandbox is busy, otherwise 0. */
  queue: number;
  source: CheckSource | null;
  aiNote: string | null;
  notes: ActivityNote[];
  gates: { iteration: number; gates: GateResult[] } | null;
  report: CheckReport | null;
  /** Whether the report is also kept in this browser, so its own page will open. */
  saved: boolean;
  error: string | null;
}

const IDLE: CheckState = { phase: "idle", request: null, title: "", stage: null, queue: 0, source: null, aiNote: null, notes: [], gates: null, report: null, saved: false, error: null };

function reduce(s: CheckState, e: CheckStreamEvent): CheckState {
  switch (e.type) {
    case "accepted":
      return { ...s, title: e.title, aiNote: e.aiNote ?? null };
    case "queued":
      return { ...s, queue: e.position };
    case "source":
      return { ...s, source: e.source };
    case "stage":
      return { ...s, stage: e.stage, queue: 0 };
    case "note": {
      const { type: _, ...note } = e;
      return { ...s, notes: [...s.notes, note] };
    }
    case "gates":
      return { ...s, gates: { iteration: e.iteration, gates: e.gates } };
    case "done":
      return { ...s, phase: "done", stage: "done", report: e.report };
    case "error":
      return { ...s, phase: "failed", error: e.message };
  }
}

/** Yields the JSON payload of every `data:` frame. */
async function* frames(body: ReadableStream<Uint8Array>): AsyncGenerator<CheckStreamEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    buffer += decoder.decode(value, { stream: true });
    let end: number;
    while ((end = buffer.indexOf("\n\n")) >= 0) {
      const data = buffer
        .slice(0, end)
        .split("\n")
        .filter((l) => l.startsWith("data: "))
        .map((l) => l.slice(6))
        .join("\n");
      buffer = buffer.slice(end + 2);
      if (data) yield JSON.parse(data) as CheckStreamEvent;
    }
  }
}

export function useCheck() {
  const [state, setState] = useState<CheckState>(IDLE);
  const active = useRef<AbortController | null>(null);

  const start = useCallback(async (request: CheckRequest) => {
    active.current?.abort();
    const ctrl = new AbortController();
    active.current = ctrl;
    const mine = (next: (s: CheckState) => CheckState) => {
      if (active.current === ctrl) setState(next);
    };
    setState({ ...IDLE, phase: "running", request, stage: "read" });
    try {
      const res = await fetch("/api/checks", { method: "POST", headers: { "Content-Type": "application/json", Accept: "text/event-stream" }, body: JSON.stringify(request), signal: ctrl.signal });
      if (!res.ok || !res.body) {
        const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
        mine((s) => ({ ...s, phase: "failed", error: body?.error?.message ?? `The server answered with HTTP ${res.status}.` }));
        return;
      }
      for await (const e of frames(res.body)) {
        const saved = e.type === "done" && saveLocalCheck(e.report);
        mine((s) => ({ ...reduce(s, e), saved }));
      }
      mine((s) => (s.phase === "running" ? { ...s, phase: "failed", error: "The connection ended before the check finished. Try again." } : s));
    } catch (e) {
      if (ctrl.signal.aborted) return;
      mine((s) => ({ ...s, phase: "failed", error: `Could not reach the server: ${(e as Error).message}` }));
    }
  }, []);

  const reset = useCallback(() => {
    active.current?.abort();
    active.current = null;
    setState(IDLE);
  }, []);

  useEffect(() => () => active.current?.abort(), []);

  return { state, start, reset };
}
