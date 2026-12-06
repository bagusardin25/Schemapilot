import fs from "node:fs";
import path from "node:path";
import type { AuditReport } from "@/lib/types";
import { config } from "./config";

/**
 * Report persistence for /reports/[id]: node:sqlite when available (Node ≥ 22.5), an in-memory
 * map otherwise. Reports hold the audited SQL and measured results only — never API keys.
 */

export interface ReportSummaryRow {
  id: string;
  title: string;
  createdAt: string;
  status: string;
  presetId: string;
}

export interface ReportStore {
  readonly kind: "sqlite" | "memory";
  /**
   * Whether a saved report outlives this server instance, so its link can be handed to someone
   * else. False for the in-memory map and for a SQLite file on a serverless host, whose disk is
   * local to one instance and discarded with it.
   */
  readonly durable: boolean;
  save(report: AuditReport): void;
  get(id: string): AuditReport | null;
  recent(limit: number): ReportSummaryRow[];
}

class MemoryStore implements ReportStore {
  readonly kind = "memory" as const;
  readonly durable = false;
  private map = new Map<string, AuditReport>();
  save(report: AuditReport) {
    this.map.set(report.id, report);
    while (this.map.size > 500) this.map.delete(this.map.keys().next().value!);
  }
  get(id: string) {
    return this.map.get(id) ?? null;
  }
  recent(limit: number) {
    return [...this.map.values()]
      .reverse()
      .slice(0, limit)
      .map((r) => ({ id: r.id, title: r.title, createdAt: r.createdAt, status: r.status ?? "verified", presetId: r.presetId }));
  }
}

interface SqliteDb {
  exec(sql: string): void;
  prepare(sql: string): { run(...args: unknown[]): unknown; get(...args: unknown[]): unknown; all(...args: unknown[]): unknown[] };
}

const MAX_SQLITE_REPORTS = 2000;

class SqliteStore implements ReportStore {
  readonly kind = "sqlite" as const;
  readonly durable = !process.env.VERCEL;
  constructor(private db: SqliteDb) {
    db.exec(`PRAGMA journal_mode = WAL`);
    db.exec(
      `CREATE TABLE IF NOT EXISTS reports (
         id TEXT PRIMARY KEY,
         created_at TEXT NOT NULL,
         preset_id TEXT,
         status TEXT,
         title TEXT,
         json TEXT NOT NULL
       )`
    );
    db.exec(`CREATE INDEX IF NOT EXISTS reports_created_at ON reports (created_at)`);
  }
  save(report: AuditReport) {
    this.db
      .prepare(`INSERT OR REPLACE INTO reports (id, created_at, preset_id, status, title, json) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(report.id, report.createdAt, report.presetId, report.status ?? "verified", report.title, JSON.stringify(report));
    // Keep disk usage bounded on long-lived servers by pruning the oldest reports beyond the cap.
    this.db
      .prepare(`DELETE FROM reports WHERE id IN (SELECT id FROM reports ORDER BY created_at DESC LIMIT -1 OFFSET ?)`)
      .run(MAX_SQLITE_REPORTS);
  }
  get(id: string) {
    const row = this.db.prepare(`SELECT json FROM reports WHERE id = ?`).get(id) as { json: string } | undefined;
    if (!row) return null;
    try {
      return JSON.parse(row.json) as AuditReport;
    } catch {
      return null;
    }
  }
  recent(limit: number) {
    return (this.db.prepare(`SELECT id, title, created_at, status, preset_id FROM reports ORDER BY created_at DESC LIMIT ?`).all(limit) as {
      id: string;
      title: string;
      created_at: string;
      status: string;
      preset_id: string;
    }[]).map((r) => ({ id: r.id, title: r.title, createdAt: r.created_at, status: r.status, presetId: r.preset_id }));
  }
}

function open(): ReportStore {
  try {
    // Resolved at runtime (no bundler involvement); older runtimes fall back to memory.
    const sqlite = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule?.("node:sqlite") as
      | { DatabaseSync: new (file: string) => SqliteDb }
      | undefined;
    if (!sqlite?.DatabaseSync) throw new Error("node:sqlite is not available in this runtime");
    fs.mkdirSync(path.dirname(config.storePath), { recursive: true });
    return new SqliteStore(new sqlite.DatabaseSync(config.storePath));
  } catch (e) {
    console.warn(`[schemapilot] report store: SQLite unavailable (${(e as Error).message}); keeping reports in memory.`);
    return new MemoryStore();
  }
}

const g = globalThis as unknown as { __schemapilotStore?: ReportStore };

export function reportStore(): ReportStore {
  if (!g.__schemapilotStore) g.__schemapilotStore = open();
  return g.__schemapilotStore;
}
