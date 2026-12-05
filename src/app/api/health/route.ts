import { healthSnapshot } from "@/server/health";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/health — server, PGlite sandbox, parser, LLM provider and queue status. `?deep=1` re-probes PGlite. */
export async function GET(req: Request) {
  const deep = new URL(req.url).searchParams.get("deep") === "1";
  const snapshot = await healthSnapshot({ deep });
  return Response.json(snapshot, { status: snapshot.ok ? 200 : 503, headers: { "Cache-Control": "no-store" } });
}
