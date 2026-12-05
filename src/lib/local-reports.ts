import type { AuditReport } from "./types";

/**
 * Reports of the audits this browser ran, kept in localStorage. On serverless hosts the
 * server's report store lives only as long as one function instance, so this is what keeps
 * /reports/[id] and "Re-run" working for the person who ran the audit.
 */

const KEY = "schemapilot:reports:v1";
/** About 40 KB each, so the list stays far below the ~5 MB localStorage quota. */
const MAX_REPORTS = 10;

const ID = /^[A-Za-z0-9_-]{6,64}$/;

function readAll(): AuditReport[] {
  try {
    const raw = window.localStorage.getItem(KEY);
    const list = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(list) ? list.filter((r): r is AuditReport => !!r && typeof r === "object" && typeof (r as AuditReport).id === "string") : [];
  } catch {
    return [];
  }
}

/** Newest first. Drops the oldest reports when the browser refuses to store more. */
export function saveLocalReport(report: AuditReport): void {
  if (typeof window === "undefined" || !ID.test(report.id)) return;
  const list = [report, ...readAll().filter((r) => r.id !== report.id)].slice(0, MAX_REPORTS);
  while (list.length) {
    try {
      window.localStorage.setItem(KEY, JSON.stringify(list));
      return;
    } catch {
      list.pop(); // quota exceeded (or storage disabled): keep fewer
    }
  }
}

export function loadLocalReport(id: string): AuditReport | null {
  if (typeof window === "undefined" || !ID.test(id)) return null;
  return readAll().find((r) => r.id === id) ?? null;
}
