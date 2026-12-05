import os from "node:os";
import path from "node:path";

/**
 * Imported first by tests that run real audits: forces the deterministic engine (no LLM, no
 * network), keeps reports out of the project's database and seeds a small dataset.
 */
process.env.SP_LLM_MODE = "off";
process.env.SP_DB_PATH = path.join(os.tmpdir(), `schemapilot-test-${process.pid}.db`);
process.env.SP_DEFAULT_ROWS ??= "8000";
