import { config } from "../config";
import { AuditRun } from "./run";

/**
 * Process-wide audit registry and admission queue. Each running audit holds a PGlite sandbox
 * (~500 MB at peak), so at most `maxConcurrentAudits` run at once and up to `maxQueuedAudits` wait.
 * Stored on globalThis so dev-server hot reloads keep in-flight audits reachable.
 */

/** Anything that can wait for a sandbox: it only has to hear its place in the queue. */
export interface Queued {
  emit(event: { type: "queued"; position: number }): unknown;
}

interface Waiting {
  run: Queued;
  start: () => void;
}

class AuditQueue {
  active = 0;
  private waiting: Waiting[] = [];

  get queued(): number {
    return this.waiting.length;
  }

  hasRoom(): boolean {
    return this.active < config.maxConcurrentAudits || this.waiting.length < config.maxQueuedAudits;
  }

  enqueue(run: Queued, task: () => Promise<void>): void {
    const start = () => {
      this.active++;
      task()
        .catch(() => undefined)
        .finally(() => {
          this.active--;
          this.next();
        });
    };
    if (this.active < config.maxConcurrentAudits) start();
    else {
      this.waiting.push({ run, start });
      this.announce();
    }
  }

  /** Removes a run that has not started yet. */
  drop(run: Queued): boolean {
    const i = this.waiting.findIndex((w) => w.run === run);
    if (i < 0) return false;
    this.waiting.splice(i, 1);
    this.announce();
    return true;
  }

  private next() {
    const n = this.waiting.shift();
    if (n) {
      this.announce();
      n.start();
    }
  }

  private announce() {
    this.waiting.forEach((w, i) => w.run.emit({ type: "queued", position: i + 1 }));
  }
}

interface Registry {
  runs: Map<string, AuditRun>;
  queue: AuditQueue;
}

const g = globalThis as unknown as { __schemapilotRegistry?: Registry };

export function registry(): Registry {
  if (!g.__schemapilotRegistry) g.__schemapilotRegistry = { runs: new Map(), queue: new AuditQueue() };
  return g.__schemapilotRegistry;
}

/** Forgets finished runs past the retention window (their reports stay in the store). */
export function sweepRuns(): void {
  const { runs } = registry();
  const now = Date.now();
  for (const [id, run] of runs) {
    if (run.finished && run.finishedAt !== null && now - run.finishedAt > config.runRetentionMs) runs.delete(id);
  }
}

export function getRun(id: string): AuditRun | undefined {
  return registry().runs.get(id);
}
