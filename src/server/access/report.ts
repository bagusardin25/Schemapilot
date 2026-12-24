import type { ActivityNote, CheckReport, CheckSource } from "@/lib/checks";
import type { AccessReport } from "./check";

/** Adds what the page needs around the engine's result. */
export function toCheckReport(report: AccessReport, about: { id: string; title: string; source: CheckSource; activity: ActivityNote[]; signup?: "open" | "closed" }): CheckReport {
  return { ...about, createdAt: new Date().toISOString(), ...report };
}
