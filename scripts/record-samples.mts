/**
 * Runs the check on the site's sample projects and stores the reports that /reports/[id] and the
 * landing page show. Run it again after a change to the engine or to a sample:
 *
 *   npm run record:samples            (rules only)
 *   npm run record:samples -- --llm   (with the configured models)
 *
 * Names of samples limit the run to them.
 */
import fs from "node:fs";
import path from "node:path";
import type { ActivityNote } from "../src/lib/checks";

const useModels = process.argv.includes("--llm");
if (useModels && fs.existsSync(".env.local")) process.loadEnvFile(".env.local");
process.env.SP_LLM_MODE = useModels ? "auto" : "off";

const [{ SAMPLES }, { runAccessCheck }, { createLlmContext }, { toCheckReport }] = await Promise.all([
  import("../src/lib/samples/index"),
  import("../src/server/access/check"),
  import("../src/server/llm/providers"),
  import("../src/server/access/report"),
]);

const out = path.resolve("src/lib/samples/recorded");
fs.mkdirSync(out, { recursive: true });
let failed = false;
// One at a time, so that the recorded durations are what a visitor would see.
const named = process.argv.slice(2).filter((a) => !a.startsWith("--"));
for (const sample of SAMPLES.filter((s) => !named.length || named.includes(s.id))) {
  const activity: ActivityNote[] = [];
  const report = await runAccessCheck(sample.files, createLlmContext(), {
    onEvent: (e) => {
      if (e.type !== "note") return;
      const { type: _, ...note } = e;
      activity.push(note);
    },
  });
  fs.writeFileSync(path.join(out, `${sample.id}.json`), `${JSON.stringify(toCheckReport(report, { id: sample.id, title: sample.title, source: { kind: "sample", sample: sample.id, files: sample.files.length }, activity }), null, 1)}\n`);
  if (report.status !== "fixed") failed = true;
  console.log(`${sample.id}: ${report.status}, ${report.findings.filter((f) => f.sure).length} proven, ${report.findings.filter((f) => !f.sure).length} questions, ${(report.stats.durationMs / 1000).toFixed(1)} s, ${report.stats.tokens} tokens ${report.stats.models.join(", ")}`);
  console.log([...activity.map((n) => `  ${n.agent}: ${n.message}${n.model ? ` [${n.model}]` : ""}`), ...report.findings.map((f) => `  - ${f.sure ? "" : "? "}[${f.severity}${f.fixed ? ", fixed" : ""}] ${f.title}`)].join("\n"));
}
process.exit(failed ? 1 : 0);
