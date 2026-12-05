import { eventToTraceEntry, type AuditEventBody, type AuditStreamEvent } from "@/lib/audit-events";
import type { AuditReport, AuditStage, TraceLogEntry } from "@/lib/types";

export type RunStatus = "queued" | "running" | "completed" | "error" | "cancelled";

type Listener = (e: AuditStreamEvent) => void;

/**
 * One audit in flight: an append-only event log (replayed to late or reconnecting SSE
 * subscribers via Last-Event-ID), live listeners, and the cancellation signal.
 */
export class AuditRun {
  readonly createdAt = new Date().toISOString();
  readonly startedAt = Date.now();
  readonly abort = new AbortController();
  status: RunStatus = "queued";
  stage: AuditStage = "idle";
  finishedAt: number | null = null;
  report: AuditReport | null = null;
  error: string | null = null;
  private readonly log: { event: AuditStreamEvent; stage: AuditStage }[] = [];
  private readonly listeners = new Set<Listener>();
  private seq = 0;

  constructor(
    readonly id: string,
    readonly title: string,
    readonly presetId: string | undefined
  ) {}

  get finished(): boolean {
    return this.status === "completed" || this.status === "error" || this.status === "cancelled";
  }

  /** The event `emit` would produce next (same seq and offset), without emitting it. */
  preview(body: AuditEventBody): AuditStreamEvent {
    return { ...body, seq: this.seq + 1, ts: Date.now() - this.startedAt } as AuditStreamEvent;
  }

  emit(body: AuditEventBody): AuditStreamEvent {
    if (body.type === "stage_changed") this.stage = body.stage;
    const event = { ...body, seq: ++this.seq, ts: Date.now() - this.startedAt } as AuditStreamEvent;
    this.log.push({ event, stage: this.stage });
    for (const l of this.listeners) {
      try {
        l(event);
      } catch {
        // a broken subscriber must not break the audit
      }
    }
    return event;
  }

  /** Replays every event after `afterSeq`, then streams live ones. Returns the unsubscribe function. */
  subscribe(afterSeq: number, listener: Listener): () => void {
    for (const { event } of this.log) if (event.seq > afterSeq) listener(event);
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  get lastSeq(): number {
    return this.seq;
  }

  /** Trace rows for the report, from the event log. */
  traceLogs(): TraceLogEntry[] {
    return this.log.map(({ event, stage }) => eventToTraceEntry(event, stage)).filter((x): x is TraceLogEntry => x !== null);
  }

  traceEntryFor(event: AuditStreamEvent): TraceLogEntry | null {
    return eventToTraceEntry(event, this.stage);
  }

  finish(status: Exclude<RunStatus, "queued" | "running">) {
    this.status = status;
    this.finishedAt = Date.now();
  }
}
