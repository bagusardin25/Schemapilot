// PGlite sandbox host. Runs inside a worker_threads Worker so a runaway query can be killed
// with worker.terminate() — PGlite executes WASM synchronously and cannot honour
// statement_timeout, so isolation has to happen at the thread level.
//
// Plain ESM on purpose: it is loaded by path at runtime, never bundled.
import { parentPort } from "node:worker_threads";
import { createHash } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";

const dbs = new Map();
let nextHandle = 1;

// Contrib extensions bundled with PGlite. Declaring them costs almost nothing at boot (they are
// unpacked only when a schema runs CREATE EXTENSION), so real-world schemas using pg_trgm,
// citext, uuid-ossp, … apply unchanged. pgvector and PostGIS are not part of this build.
const CONTRIB = ["pg_trgm", "citext", "uuid_ossp", "pgcrypto", "hstore", "ltree", "btree_gin", "btree_gist", "cube", "earthdistance", "fuzzystrmatch", "unaccent", "intarray", "tablefunc", "seg", "isn", "tsm_system_rows", "tsm_system_time", "bloom", "dict_int"];
let extensionsPromise = null;
function loadExtensions() {
  extensionsPromise ??= Promise.all(
    CONTRIB.map((name) =>
      import(`@electric-sql/pglite/contrib/${name}`).then(
        (m) => [name, m[name]],
        () => null
      )
    )
  ).then((entries) => Object.fromEntries(entries.filter((e) => e && e[1])));
  return extensionsPromise;
}

// Return every common type as Postgres' own text output so hashing is byte-faithful.
const RAW_OIDS = [
  16, 17, 18, 19, 20, 21, 23, 25, 26, 114, 142, 700, 701, 790, 1042, 1043, 1082, 1083, 1114, 1184, 1186, 1266,
  1560, 1562, 1700, 2950, 3802, 869, 650, 829, 774,
  // arrays
  1000, 1001, 1005, 1007, 1009, 1015, 1016, 1021, 1022, 1028, 1115, 1182, 1185, 1231, 199, 2951, 3807,
];
const RAW = Object.fromEntries(RAW_OIDS.map((oid) => [oid, (v) => v]));
const FLOAT_OIDS = new Set([700, 701]);

function getDb(handle) {
  const db = dbs.get(handle);
  if (!db) throw Object.assign(new Error(`sandbox handle ${handle} is closed`), { code: "SP001" });
  return db;
}

function serializeError(e) {
  return {
    message: String(e?.message ?? e),
    code: e?.code,
    position: e?.position,
    detail: e?.detail,
    hint: e?.hint,
    where: e?.where,
    table: e?.table,
    column: e?.column,
    constraint: e?.constraint,
  };
}

function slimResult(r, maxRows = 2000) {
  return {
    rows: (r.rows ?? []).slice(0, maxRows),
    fields: r.fields ?? [],
    affectedRows: r.affectedRows ?? 0,
    rowCount: r.rows?.length ?? 0,
  };
}

function canonValue(v, oid) {
  if (v === null || v === undefined) return null;
  if (typeof v === "string") {
    if (FLOAT_OIDS.has(oid)) {
      const n = Number(v);
      // Float sums depend on scan order; compare at 12 significant digits.
      return Number.isFinite(n) ? String(Number(n.toPrecision(12))) : v;
    }
    return v;
  }
  return JSON.stringify(v);
}

async function digest(db, sql, keepRows) {
  const t0 = performance.now();
  const res = await db.query(sql, [], { rowMode: "array", parsers: RAW });
  const ms = performance.now() - t0;
  const fields = res.fields ?? [];
  const header = JSON.stringify(fields.map((f) => f.name));
  const lines = (res.rows ?? []).map((row) => JSON.stringify(row.map((v, i) => canonValue(v, fields[i]?.dataTypeID))));
  const ordered = createHash("sha256");
  ordered.update(header);
  for (const l of lines) ordered.update("\n" + l);
  const sorted = [...lines].sort();
  const multiset = createHash("sha256");
  multiset.update(header);
  for (const l of sorted) multiset.update("\n" + l);
  return {
    rowCount: lines.length,
    columns: fields.map((f) => f.name),
    multisetHash: multiset.digest("hex"),
    orderedHash: ordered.digest("hex"),
    sample: lines.slice(0, 3),
    sortedRows: keepRows ? sorted.slice(0, 5000) : undefined,
    ms,
  };
}

async function handle(msg) {
  switch (msg.op) {
    case "ping":
      return { ok: true };
    case "open": {
      const extensions = await loadExtensions();
      const opts = msg.dataDir ? { loadDataDir: new Blob([msg.dataDir]), extensions } : { extensions };
      const db = new PGlite(opts);
      await db.waitReady;
      const h = nextHandle++;
      dbs.set(h, db);
      return { handle: h };
    }
    case "exec": {
      const res = await getDb(msg.handle).exec(msg.sql);
      return res.map((r) => slimResult(r, msg.maxRows));
    }
    case "query": {
      const res = await getDb(msg.handle).query(msg.sql, msg.params ?? [], {
        rowMode: msg.rowMode ?? "object",
        parsers: msg.raw ? RAW : undefined,
      });
      return slimResult(res, msg.maxRows ?? 100000);
    }
    case "digest":
      return digest(getDb(msg.handle), msg.sql, Boolean(msg.keepRows));
    case "dump": {
      const blob = await getDb(msg.handle).dumpDataDir("gzip");
      return new Uint8Array(await blob.arrayBuffer());
    }
    case "close": {
      const db = dbs.get(msg.handle);
      dbs.delete(msg.handle);
      if (db && !db.closed) await db.close();
      return { closed: true };
    }
    default:
      throw new Error(`unknown sandbox op ${msg.op}`);
  }
}

parentPort.on("message", async (msg) => {
  try {
    const result = await handle(msg);
    if (result instanceof Uint8Array) parentPort.postMessage({ id: msg.id, ok: true, result }, [result.buffer]);
    else parentPort.postMessage({ id: msg.id, ok: true, result });
  } catch (e) {
    parentPort.postMessage({ id: msg.id, ok: false, error: serializeError(e) });
  }
});
