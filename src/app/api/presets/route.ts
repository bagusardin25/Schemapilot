import { BONUS_SCENARIOS, PRESET_SCENARIOS } from "@/lib/presets";

// Static data: rendered once at build time.
export const dynamic = "force-static";

/** GET /api/presets — the three production scenarios, ready to load into the playground. */
export function GET() {
  const presets = PRESET_SCENARIOS.map(({ report, ...p }) => ({ ...p, showcaseReportId: report.id }));
  return Response.json({ presets, bonus: BONUS_SCENARIOS });
}
