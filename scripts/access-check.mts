/**
 * Breaks into a rebuilt copy of a Supabase project as a stranger, writes the rules that stop it
 * and proves that the app still works. Nothing ever connects to a live database.
 *
 *   npm run check:access -- --repo https://github.com/owner/repo
 *   npm run check:access -- --dir supabase/migrations --out-sql fix.sql
 *
 * Exit codes: 0 nothing proven, 1 proven problems, 2 the check could not run.
 */
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

const HELP = `Usage: npm run check:access -- (--repo <github-url> | --dir <folder> | --file <file.sql>) [options]

  --signup open|closed   Can anybody create an account? Settles questions about signed-in users.
  --close <id>           This open door is a mistake: close it. For example notes:leak. Repeatable.
  --keep <id>            This door is open on purpose. Repeatable.
  --llm                  Let the configured models judge and repair (default: rules only)
  --out-sql <path>       Write the proven fix as a migration
  --out-rollback <path>  Write the SQL that undoes it
  --out-json <path>      Write the whole report
  -h, --help             Show this help`;

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      repo: { type: "string" },
      dir: { type: "string" },
      file: { type: "string" },
      signup: { type: "string" },
      close: { type: "string", multiple: true },
      keep: { type: "string", multiple: true },
      llm: { type: "boolean" },
      "out-sql": { type: "string" },
      "out-rollback": { type: "string" },
      "out-json": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help || [values.repo, values.dir, values.file].filter(Boolean).length !== 1 || (values.signup && !["open", "closed"].includes(values.signup))) {
    console.log(HELP);
    return values.help ? 0 : 2;
  }
  process.env.SP_LLM_MODE = values.llm ? "auto" : "off";
  const [{ runAccessCheck }, { importProject }, { createLlmContext }] = await Promise.all([import("../src/server/access/check"), import("../src/server/access/source"), import("../src/server/llm/providers")]);

  let files: { path: string; sql: string }[];
  if (values.repo) {
    const src = await importProject(values.repo);
    for (const w of src.warnings) console.error(`[warn] ${w}`);
    files = src.files;
  } else if (values.dir) {
    const dir = path.resolve(values.dir);
    files = fs
      .readdirSync(dir, { recursive: true, encoding: "utf8" })
      .filter((f) => f.endsWith(".sql"))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
      .map((f) => ({ path: f.replace(/\\/g, "/"), sql: fs.readFileSync(path.join(dir, f), "utf8") }));
  } else files = [{ path: path.basename(values.file!), sql: fs.readFileSync(values.file!, "utf8") }];

  const report = await runAccessCheck(files, createLlmContext(), {
    openSignup: values.signup ? values.signup === "open" : undefined,
    answers: Object.fromEntries([...(values.close ?? []).map((id) => [id, "close"] as const), ...(values.keep ?? []).map((id) => [id, "keep"] as const)]),
    onEvent: (e) => {
      if (e.type === "note") console.error(`${e.agent.padEnd(12)} ${e.message}${e.model ? ` [${e.model}]` : ""}`);
      if (e.type === "gates") for (const g of e.gates) console.error(`${g.passed ? "  PASS" : "  FAIL"} ${g.gate}: ${g.reason}`);
    },
  });

  const proven = report.findings.filter((f) => f.sure);
  const questions = report.findings.filter((f) => !f.sure && !f.fixed);
  console.log(`\n${report.status.replace(/_/g, " ").toUpperCase()} · ${report.stats.tables} table${report.stats.tables === 1 ? "" : "s"} · ${report.stats.attempts} attempts · ${(report.stats.durationMs / 1000).toFixed(1)} s`);
  for (const f of proven) console.log(`\n[${f.severity}]${f.fixed ? " fixed" : ""} ${f.title}\n  ${f.cause}`);
  if (questions.length) console.log(`\nQuestions only you can answer:`);
  for (const f of questions) console.log(`  - ${f.title} ${f.question === "signup" ? "Can anybody create an account? (--signup)" : `Is that intended? (--close or --keep "${f.id}")`}`);
  const untried = (report.functions ?? []).filter((f) => f.verdict === "untried");
  if (untried.length) console.log(`\nFunctions that could not be tried: ${untried.map((f) => f.fn).join(", ")}`);
  for (const b of report.broken) console.log(`\n[broken rule] ${b.error} (${b.tables.join(", ")})`);
  for (const c of report.appChanges) console.log(`\n[app change] ${c}`);

  const write = (file: string | undefined, text: string) => {
    if (!file) return;
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    fs.writeFileSync(path.resolve(file), `${text}\n`, "utf8");
  };
  write(values["out-sql"], report.migration);
  write(values["out-rollback"], report.rollback);
  write(values["out-json"], JSON.stringify(report, null, 2));
  return proven.length ? 1 : 0;
}

main()
  .then((code) => process.exit(code))
  .catch((e: Error) => {
    console.error(`Could not run the check: ${e.message}`);
    process.exit(2);
  });
