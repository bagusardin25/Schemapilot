/**
 * Copies the LLM provider keys from .env.local to the linked Vercel project (Production and
 * Preview, stored as Secret), through the Vercel CLI this machine is already logged in to.
 * The values are never printed: the output names each variable and its length only.
 *
 *   node scripts/vercel-env-push.mjs              # send the keys
 *   node scripts/vercel-env-push.mjs --dry-run    # report what would be sent, call nothing
 *
 * A new deployment is needed afterwards: environment variables apply to deployments made after
 * they are set.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";

const NAMES = ["GOOGLE_GENERATIVE_AI_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "DEEPSEEK_API_KEY"];
const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const fileArg = args.find((a) => a.startsWith("--file="))?.slice("--file=".length);
const file = fileArg ?? new URL("../.env.local", import.meta.url);

let env;
try {
  env = parseEnv(readFileSync(file, "utf8"));
} catch (e) {
  console.error(`Cannot read ${fileArg ?? ".env.local"}: ${e.message}`);
  process.exit(1);
}

let sent = 0;
let failed = 0;
for (const name of NAMES) {
  const value = (env[name] ?? "").trim();
  if (value.length < 20) {
    console.log(`-  ${name}: empty or too short in .env.local, skipped`);
    continue;
  }
  // The CLI is a .cmd shim on Windows and has to go through a shell, so only a value made of
  // characters a shell never interprets is passed on.
  if (!/^[A-Za-z0-9_.-]+$/.test(value)) {
    console.log(`!  ${name}: contains characters other than letters, digits, "_", "-" and "."; skipped (check for quotes or spaces)`);
    failed++;
    continue;
  }
  if (dryRun) {
    console.log(`✓  ${name}: would be sent (${value.length} characters)`);
    sent++;
    continue;
  }
  const r = spawnSync("vercel", ["env", "add", name, "production,preview", "--sensitive", "--force", "--value", value], {
    shell: true,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (r.status === 0) {
    console.log(`✓  ${name}: saved to Production and Preview (${value.length} characters)`);
    sent++;
  } else {
    failed++;
    const out = `${r.stdout ?? ""}\n${r.stderr ?? ""}${r.error ? `\n${r.error.message}` : ""}`.split(value).join("***");
    console.log(`✗  ${name}: the Vercel CLI refused it\n${out.trim().split(/\r?\n/).slice(-6).map((l) => `     ${l}`).join("\n")}`);
  }
}

console.log(
  dryRun
    ? `\nDry run: ${sent} of ${NAMES.length} keys are ready to send.`
    : `\n${sent} of ${NAMES.length} keys saved${failed ? `, ${failed} failed` : ""}. They apply to the next deployment.`
);
process.exit(failed ? 1 : 0);
