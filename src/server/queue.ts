import { config } from "./config";

/**
 * The line in front of the sandboxes. A check holds a whole PostgreSQL in memory, so only
 * `maxConcurrentChecks` run at once and up to `maxQueuedChecks` wait. Kept on globalThis so that
 * hot reloads of the dev server do not lose count.
 */

/** Anything that can wait for a sandbox: it only has to hear its place in the line. */
export interface Queued {
  emit(event: { type: "queued"; position: number }): unknown;
}

class SandboxQueue {
  active = 0;
  private waiting: { who: Queued; start: () => void }[] = [];

  get queued(): number {
    return this.waiting.length;
  }

  hasRoom(): boolean {
    return this.active < config.maxConcurrentAudits || this.waiting.length < config.maxQueuedAudits;
  }

  enqueue(who: Queued, task: () => Promise<void>): void {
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
      this.waiting.push({ who, start });
      this.announce();
    }
  }

  /** Takes somebody out of the line. False when their turn has already come. */
  drop(who: Queued): boolean {
    const i = this.waiting.findIndex((w) => w.who === who);
    if (i < 0) return false;
    this.waiting.splice(i, 1);
    this.announce();
    return true;
  }

  private next() {
    const n = this.waiting.shift();
    if (!n) return;
    this.announce();
    n.start();
  }

  private announce() {
    this.waiting.forEach((w, i) => w.who.emit({ type: "queued", position: i + 1 }));
  }
}

const g = globalThis as unknown as { __trespassQueue?: SandboxQueue };

export const sandboxQueue = (): SandboxQueue => (g.__trespassQueue ??= new SandboxQueue());
