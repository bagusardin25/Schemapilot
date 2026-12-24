import type { CheckReport } from "./checks";

/**
 * Reports of the checks this browser ran. They describe open doors, so the server never keeps
 * them: this copy in localStorage is the only one, and /reports/[id] reads it back.
 */

const KEY = "access-checks:v1";
const MAX_REPORTS = 10;
const ID = /^[A-Za-z0-9_-]{6,64}$/;

function readAll(): CheckReport[] {
  try {
    const list = JSON.parse(window.localStorage.getItem(KEY) ?? "[]") as unknown;
    return Array.isArray(list) ? list.filter((r): r is CheckReport => !!r && typeof (r as CheckReport).id === "string" && Array.isArray((r as CheckReport).findings)) : [];
  } catch {
    return [];
  }
}

/** Newest first. Drops the oldest reports when the browser refuses to store more. */
export function saveLocalCheck(report: CheckReport): boolean {
  if (typeof window === "undefined" || !ID.test(report.id)) return false;
  const list = [report, ...readAll().filter((r) => r.id !== report.id)].slice(0, MAX_REPORTS);
  while (list.length) {
    try {
      window.localStorage.setItem(KEY, JSON.stringify(list));
      return true;
    } catch {
      list.pop();
    }
  }
  return false;
}

export const loadLocalCheck = (id: string): CheckReport | null => (typeof window === "undefined" || !ID.test(id) ? null : (readAll().find((r) => r.id === id) ?? null));
