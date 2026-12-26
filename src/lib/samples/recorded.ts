import type { CheckReport } from "@/lib/checks";
import clinic from "./recorded/clinic-bookings.json";
import studio from "./recorded/image-studio.json";
import shop from "./recorded/online-shop.json";
import team from "./recorded/team-invoices.json";

/** Real runs of the check on the samples, stored by scripts/record-samples.mts. */
export const RECORDED = {
  "clinic-bookings": clinic as unknown as CheckReport,
  "online-shop": shop as unknown as CheckReport,
  "team-invoices": team as unknown as CheckReport,
  "image-studio": studio as unknown as CheckReport,
} as const;

export const recordedReport = (id: string): CheckReport | undefined => (Object.hasOwn(RECORDED, id) ? RECORDED[id as keyof typeof RECORDED] : undefined);
