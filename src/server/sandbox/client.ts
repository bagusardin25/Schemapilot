import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { config } from "../config";

/** What the worker passes on of a PostgreSQL error. */
export interface PgErrorInfo {
  message: string;
  code?: string;
}

function tidy(message: string): string {
  const first = (message ?? "").split("\n")[0] ?? "";
  return first.length > 600 ? `${first.slice(0, 600)}…` : first;
}

/** A statement failed inside the sandbox (syntax, constraint, permission, ...). */
export class SandboxQueryError extends Error {
  /** PostgreSQL's SQLSTATE, e.g. "42501" for a refused request. */
  readonly code?: string;
  constructor(info: PgErrorInfo) {
    super(tidy(info.message));
    this.name = "SandboxQueryError";
    this.code = info.code;
  }
}

/** The watchdog fired: the worker (and its database) was terminated. */
export class SandboxTimeoutError extends Error {
  constructor(op: string, timeoutMs: number) {
    super(`Sandbox ${op} exceeded the ${Math.round(timeoutMs / 1000)}s watchdog; the PGlite worker was terminated.`);
    this.name = "SandboxTimeoutError";
  }
}

export class SandboxClosedError extends Error {
  constructor(message = "Sandbox is closed.") {
    super(message);
    this.name = "SandboxClosedError";
  }
}

interface PendingCall {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

const g = globalThis as typeof globalThis & { __trespassSandboxes?: { live: number; created: number; timeouts: number } };
export const sandboxStats = (g.__trespassSandboxes ??= { live: 0, created: 0, timeouts: 0 });

export interface CallOptions {
  timeoutMs?: number;
}

/**
 * One isolated PGlite database living in its own worker thread. Every call is guarded by a
 * watchdog; if it fires, the thread is terminated (the only way to stop WASM mid-query) and
 * the sandbox becomes unusable. Closing terminates the thread too, which gives the memory of the
 * whole database back at once.
 */
export class Sandbox {
  private readonly worker: Worker;
  private readonly pending = new Map<number, PendingCall>();
  private seq = 0;
  private dead: Error | null = null;

  private constructor() {
    const workerPath = config.sandbox.workerPath;
    if (!existsSync(workerPath)) {
      throw new Error(`PGlite worker script not found at ${workerPath} (set SP_WORKER_PATH).`);
    }
    this.worker = new Worker(workerPath, {
      // Bounds the worker's JS heap so a pathological result set cannot OOM the parent process
      // (WASM linear memory for PGlite is allocated outside V8's old generation).
      resourceLimits: { maxOldGenerationSizeMb: 512, maxYoungGenerationSizeMb: 128 },
    });
    sandboxStats.live++;
    sandboxStats.created++;
    this.worker.on("message", (m: { id: number; result?: unknown; error?: PgErrorInfo }) => {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.error) p.reject(new SandboxQueryError(m.error));
      else p.resolve(m.result);
    });
    this.worker.on("error", (e) => this.kill(e instanceof Error ? e : new Error(String(e))));
    this.worker.on("exit", (code) => this.kill(new SandboxClosedError(`Sandbox worker exited (code ${code}).`)));
  }

  /** Boots a fresh database, optionally restored from a `dump()` snapshot. */
  static async create(opts: { dataDir?: Uint8Array; timeoutMs?: number } = {}): Promise<Sandbox> {
    const sb = new Sandbox();
    try {
      await sb.call("open", { dataDir: opts.dataDir }, opts.timeoutMs ?? 90_000);
      return sb;
    } catch (e) {
      sb.close();
      throw e;
    }
  }

  private kill(reason: Error) {
    if (this.dead) return;
    this.dead = reason;
    sandboxStats.live = Math.max(0, sandboxStats.live - 1);
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(reason);
    }
    this.pending.clear();
    void this.worker.terminate().catch(() => undefined);
  }

  private call<T>(op: string, payload: Record<string, unknown>, timeoutMs: number): Promise<T> {
    if (this.dead) return Promise.reject(this.dead instanceof SandboxTimeoutError ? this.dead : new SandboxClosedError());
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        sandboxStats.timeouts++;
        this.kill(new SandboxTimeoutError(op, timeoutMs));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.worker.postMessage({ id, op, ...payload });
    });
  }

  /** Runs one or more statements. Several in one string run as one implicit transaction. */
  exec(sql: string, opts: CallOptions = {}): Promise<void> {
    return this.call("exec", { sql }, opts.timeoutMs ?? config.sandbox.statementTimeoutMs);
  }

  /** Runs one statement with parameters and returns its rows. */
  query<R = Record<string, unknown>>(sql: string, params: unknown[] = [], opts: CallOptions = {}): Promise<{ rows: R[] }> {
    return this.call("query", { sql, params }, opts.timeoutMs ?? config.sandbox.statementTimeoutMs);
  }

  /** Gzipped tarball of the data directory; `Sandbox.create({ dataDir })` restores it. */
  dump(opts: CallOptions = {}): Promise<Uint8Array> {
    return this.call("dump", {}, opts.timeoutMs ?? 90_000);
  }

  close(): void {
    this.kill(new SandboxClosedError());
  }
}
