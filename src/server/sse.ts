import type { AuditStreamEvent } from "@/lib/audit-events";
import type { AuditRun } from "./orchestrator/run";

/** Server-Sent Events plumbing shared by POST /api/audits (stream mode) and GET /api/audits/[id]/stream. */

const HEARTBEAT_MS = 15_000;

const enc = new TextEncoder();

// no-transform keeps the server's gzip from buffering the stream; X-Accel-Buffering does the same for nginx.
export const SSE_HEADERS = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache, no-store, no-transform",
  Connection: "keep-alive",
  "X-Accel-Buffering": "no",
} as const;

export const isTerminal = (e: AuditStreamEvent) => e.type === "audit_completed" || e.type === "audit_error";

export const sseFrame = (e: AuditStreamEvent) => `id: ${e.seq}\ndata: ${JSON.stringify(e)}\n\n`;

/** A named event outside the run's numbered log (no `id:`, so it never moves Last-Event-ID). */
export const sseNamed = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

/**
 * A stream for work that lives exactly as long as its own request: `send` writes one event,
 * `close` ends the stream, and `onAbandon` runs once if the client leaves first.
 */
export function openEventStream<E>(signal: AbortSignal, onAbandon: () => void): { stream: ReadableStream<Uint8Array>; send: (event: E) => void; close: () => void } {
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  let closed = false;
  const write = (text: string) => {
    if (closed || !controller) return;
    try {
      controller.enqueue(enc.encode(text));
    } catch {
      end(true);
    }
  };
  const heartbeat = setInterval(() => write(`: keep-alive\n\n`), HEARTBEAT_MS);
  const onAbort = () => end(true);
  const end = (abandoned: boolean) => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    signal.removeEventListener("abort", onAbort);
    try {
      controller?.close();
    } catch {
      // already closed by the consumer
    }
    if (abandoned) onAbandon();
  };
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
    cancel() {
      end(true);
    },
  });
  if (signal.aborted) end(true);
  else signal.addEventListener("abort", onAbort);
  return { stream, send: (event) => write(`data: ${JSON.stringify(event)}\n\n`), close: () => end(false) };
}

interface RunStreamOptions {
  /** Replay the run's log after this sequence number before delivering live events. */
  afterSeq: number;
  /** The request's signal: the stream closes when the client goes away. */
  signal: AbortSignal;
  /** Raw SSE text written before the first event. */
  prelude?: string;
  /** Rewrites an event just before it is written (the run's own log is left untouched). */
  decorate?: (e: AuditStreamEvent) => AuditStreamEvent;
  /** Called once if the client disconnects before the terminal event was written. */
  onAbandon?: () => void;
  /** Called once whenever the stream finishes or disconnects (for timer cleanup). */
  onClose?: () => void;
}

/**
 * Streams a run's events as SSE: replay after `afterSeq`, then live events, a comment every
 * 15 s so proxies keep the connection open, and the end of the stream after
 * `audit_completed` / `audit_error`.
 */
export function runEventStream(run: AuditRun, opts: RunStreamOptions): ReadableStream<Uint8Array> {
  let cleanup = (_abandoned: boolean) => {};
  return new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let terminal = false;
      let unsubscribe: (() => void) | null = null;

      const write = (text: string) => {
        if (closed) return;
        try {
          controller.enqueue(enc.encode(text));
        } catch {
          close(true);
        }
      };
      const heartbeat = setInterval(() => write(`: keep-alive\n\n`), HEARTBEAT_MS);
      const onAbort = () => close(true);
      const close = (abandoned: boolean) => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        unsubscribe?.();
        opts.signal.removeEventListener("abort", onAbort);
        try {
          controller.close();
        } catch {
          // already closed by the consumer
        }
        if (abandoned && !terminal) opts.onAbandon?.();
        opts.onClose?.();
      };
      cleanup = close;

      if (opts.prelude) write(opts.prelude);
      // Replays the log after `afterSeq` synchronously, then delivers live events.
      unsubscribe = run.subscribe(opts.afterSeq, (e) => {
        write(sseFrame(opts.decorate ? opts.decorate(e) : e));
        if (isTerminal(e)) {
          terminal = true;
          if (unsubscribe) close(false);
        }
      });
      if (terminal || run.finished) close(false);
      else if (opts.signal.aborted) close(true);
      else opts.signal.addEventListener("abort", onAbort);
    },
    cancel() {
      cleanup(true);
    },
  });
}
