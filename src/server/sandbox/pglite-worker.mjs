// PGlite sandbox host. Runs inside a worker_threads Worker so a runaway query can be killed
// with worker.terminate(): PGlite executes WASM synchronously and cannot honour
// statement_timeout, so isolation has to happen at the thread level.
//
// Plain ESM on purpose: it is loaded by path at runtime, never bundled.
import { parentPort } from "node:worker_threads";
import { PGlite } from "@electric-sql/pglite";

// Contrib extensions bundled with PGlite. Declaring them costs almost nothing at boot (they are
// unpacked only when a schema runs CREATE EXTENSION), so real-world schemas using pg_trgm,
// citext, uuid-ossp, … apply unchanged. pgvector and PostGIS are not part of this build.
const CONTRIB = ["pg_trgm", "citext", "uuid_ossp", "pgcrypto", "hstore", "ltree", "btree_gin", "btree_gist", "cube", "earthdistance", "fuzzystrmatch", "unaccent", "intarray", "tablefunc", "seg", "isn", "tsm_system_rows", "tsm_system_time", "bloom", "dict_int"];

async function loadExtensions() {
  const entries = await Promise.all(
    CONTRIB.map((name) =>
      import(`@electric-sql/pglite/contrib/${name}`).then(
        (m) => [name, m[name]],
        () => null
      )
    )
  );
  return Object.fromEntries(entries.filter((e) => e && e[1]));
}

/** The one database of this worker. */
let db = null;

async function handle(msg) {
  switch (msg.op) {
    case "open": {
      const extensions = await loadExtensions();
      db = new PGlite(msg.dataDir ? { loadDataDir: new Blob([msg.dataDir]), extensions } : { extensions });
      await db.waitReady;
      return undefined;
    }
    case "exec":
      await db.exec(msg.sql);
      return undefined;
    case "query":
      return { rows: (await db.query(msg.sql, msg.params ?? [])).rows ?? [] };
    case "dump":
      return new Uint8Array(await (await db.dumpDataDir("gzip")).arrayBuffer());
    default:
      throw new Error(`unknown sandbox op ${msg.op}`);
  }
}

parentPort.on("message", async (msg) => {
  try {
    const result = await handle(msg);
    parentPort.postMessage({ id: msg.id, result }, result instanceof Uint8Array ? [result.buffer] : []);
  } catch (e) {
    parentPort.postMessage({ id: msg.id, error: { message: String(e?.message ?? e), code: e?.code } });
  }
});
