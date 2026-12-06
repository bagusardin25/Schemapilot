import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { config } from "../config";

/** Postgres error fields forwarded from the worker. */
export interface PgErrorInfo {
  message: string;
  code?: string;
  position?: string;
  detail?: string;
  hint?: string;
  where?: string;
  table?: string;
  column?: string;
  constraint?: string;
}

function tidy(message: string): string {
  const first = (message ?? "").split("\n")[0] ?? "";
  return first.length > 600 ? `${first.slice(0, 600)}…` : first;
}

/** A statement failed inside the sandbox (syntax, constraint, lock, ...). */
export class SandboxQueryError extends Error {
  readonly code?: string;
  readonly position?: number;
  readonly detail?: string;
  readonly hint?: string;
  readonly constraint?: string;
  constructor(info: PgErrorInfo) {
    super(tidy(info.message));
    this.name = "SandboxQueryError";
    this.code = info.code;
    this.position = info.position ? Number(info.position) : undefined;
    this.detail = info.detail;
    this.hint = info.hint;
    this.constraint = info.constraint;
  }
}

/** The watchdog fired: the worker (and its database) was terminated. */
export class SandboxTimeoutError extends Error {
  readonly op: string;
  readonly timeoutMs: number;
  constructor(op: string, timeoutMs: number) {
    super(`Sandbox ${op} exceeded the ${Math.round(timeoutMs / 1000)}s watchdog; the PGlite worker was terminated.`);
    this.name = "SandboxTimeoutError";
    this.op = op;
    this.timeoutMs = timeoutMs;
  }
}

export class SandboxClosedError extends Error {
  constructor(message = "Sandbox is closed.") {
    super(message);
    this.name = "SandboxClosedError";
  }
}

export interface QueryField {
  name: string;
  dataTypeID: number;
}

export interface QueryResult<R = Record<string, unknown>> {
  rows: R[];
  fields: QueryField[];
  affectedRows: number;
  rowCount: number;
}

export interface RowsetDigest {
  rowCount: number;
  columns: string[];
  /** Order-insensitive hash of the canonical rows (the equivalence verdict). */
  multisetHash: string;
  /** Order-sensitive hash (informational; differs when ORDER BY ties resolve differently). */
  orderedHash: string;
  sample: string[];
  sortedRows?: string[];
  ms: number;
}

interface PendingCall {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

interface SandboxStats {
  live: number;
  created: number;
  timeouts: number;
}

const g = globalThis as typeof globalThis & { __spSandboxStats?: SandboxStats };
export const sandboxStats: SandboxStats = (g.__spSandboxStats ??= { live: 0, created: 0, timeouts: 0 });

export interface CallOptions {
  timeoutMs?: number;
}

/**
 * One isolated PGlite database living in its own worker thread. Every call is guarded by a
 * watchdog; if it fires, the thread is terminated (the only way to stop WASM mid-query) and
 * the sandbox becomes unusable. Closing terminates the thread so the ~300 MB WASM heap is
 * released deterministically.
 */
export class Sandbox {
  private readonly worker: Worker;
  private readonly pending = new Map<number, PendingCall>();
  private seq = 0;
  private dead: Error | null = null;
  private handle = 0;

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
    this.worker.on("message", (m: { id: number; ok: boolean; result?: unknown; error?: PgErrorInfo }) => {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.ok) p.resolve(m.result);
      else p.reject(new SandboxQueryError(m.error ?? { message: "unknown sandbox error" }));
    });
    this.worker.on("error", (e) => this.kill(e instanceof Error ? e : new Error(String(e))));
    this.worker.on("exit", (code) => this.kill(new SandboxClosedError(`Sandbox worker exited (code ${code}).`)));
  }

  /** Boots a fresh database, optionally restored from a `dump()` snapshot. */
  static async create(opts: { dataDir?: Uint8Array; timeoutMs?: number } = {}): Promise<Sandbox> {
    const sb = new Sandbox();
    try {
      const { handle } = await sb.call<{ handle: number }>("open", { dataDir: opts.dataDir }, opts.timeoutMs ?? 90_000);
      sb.handle = handle;
      return sb;
    } catch (e) {
      sb.close();
      throw e;
    }
  }

  get alive(): boolean {
    return this.dead === null;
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
      this.worker.postMessage({ id, op, handle: this.handle, ...payload });
    });
  }

  /** Simple-protocol execution. Multi-statement strings run as one implicit transaction. */
  exec(sql: string, opts: CallOptions & { maxRows?: number } = {}): Promise<QueryResult[]> {
    return this.call("exec", { sql, maxRows: opts.maxRows }, opts.timeoutMs ?? config.sandbox.statementTimeoutMs);
  }

  /** Extended-protocol single statement. `raw` returns Postgres' text output for common types. */
  query<R = Record<string, unknown>>(
    sql: string,
    params: unknown[] = [],
    opts: CallOptions & { rowMode?: "object" | "array"; raw?: boolean; maxRows?: number } = {}
  ): Promise<QueryResult<R>> {
    return this.call(
      "query",
      { sql, params, rowMode: opts.rowMode, raw: opts.raw, maxRows: opts.maxRows },
      opts.timeoutMs ?? config.sandbox.statementTimeoutMs
    );
  }

  /** Runs a query and returns canonical multiset / ordered SHA-256 digests of its rows. */
  digest(sql: string, opts: CallOptions & { keepRows?: boolean } = {}): Promise<RowsetDigest> {
    return this.call("digest", { sql, keepRows: opts.keepRows }, opts.timeoutMs ?? config.sandbox.statementTimeoutMs);
  }

  /** Gzipped tarball of the data directory; `Sandbox.create({ dataDir })` restores it. */
  dump(opts: CallOptions = {}): Promise<Uint8Array> {
    return this.call("dump", {}, opts.timeoutMs ?? 90_000);
  }

  close(): void {
    this.kill(new SandboxClosedError());
  }
}

/** Runs `fn` with a fresh sandbox and always tears the worker down afterwards. */
export async function withSandbox<T>(
  opts: { dataDir?: Uint8Array },
  fn: (sb: Sandbox) => Promise<T>
): Promise<T> {
  const sb = await Sandbox.create(opts);
  try {
    return await fn(sb);
  } finally {
    sb.close();
  }
}
