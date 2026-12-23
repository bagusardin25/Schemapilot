# SchemaPilot

**The autonomous PostgreSQL migration & workload guard that proves its fixes.**

[![Live App](https://img.shields.io/badge/Live_App-schemapilot--seven.vercel.app-4fae7c?style=flat-square)](https://schemapilot-seven.vercel.app)
[![CI](https://github.com/bagusardin25/Schemapilot/actions/workflows/ci.yml/badge.svg)](https://github.com/bagusardin25/Schemapilot/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-8fb2dc?style=flat-square)](LICENSE)

> **Try it live (no login required):** <https://schemapilot-seven.vercel.app> · Paste any SQL or import a public GitHub PR directly in the browser.  
> **Demo video:** _YouTube link to be added after final take upload._

SchemaPilot audits a PostgreSQL migration together with the queries it has to serve. It replays both inside a throwaway PostgreSQL sandbox ([PGlite](https://pglite.dev), real Postgres compiled to WASM) seeded with tens of thousands of skewed rows. Then it rewrites the migration into a zero-downtime patch with better indexes and queries. No patch counts as fixed until it passes **three deterministic, non-LLM verification gates**. A rejected patch goes back to the optimizer with the exact diagnostic, up to 3 iterations.

- **Lock safety:** finds `ACCESS EXCLUSIVE` hazards, table rewrites and blocking index builds, then rewrites them as expand → backfill → contract with `CONCURRENTLY`, `NOT VALID` + `VALIDATE`, `lock_timeout` and a rollback that is actually executed.
- **Semantic equivalence:** every READ result set must hash identically (SHA-256 over canonically sorted rows) before and after the patch.
- **Measured tradeoff:** `EXPLAIN (ANALYZE, BUFFERS)` medians prove the read speedup, and a batched write replay proves the new indexes don't make writes too expensive.

It runs **without any API key**. When no LLM is configured every agent falls back to a deterministic engine, and the sandbox, gates and proofs run exactly the same.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/home-dark.png">
    <img src="docs/screenshots/home-light.png" width="900" alt="SchemaPilot landing page. The hero replays the recorded flash-sale audit: the rewritten migration on the left, the tool trace on the right, and three passed gates below.">
  </picture>
</p>

---

## Contents

- [How it works](#how-it-works)
- [Screenshots](#screenshots)
- [Recorded results](#recorded-results)
- [Quick start](#quick-start)
- [CI & GitHub Actions](#ci--github-actions)
- [Configuration](#configuration)
- [HTTP API](#http-api)
- [The three gates](#the-three-gates)
- [Project structure](#project-structure)
- [Deployment](#deployment)
- [Security & privacy](#security--privacy)
- [Limitations](#limitations)
- [License](#license)

## How it works

```mermaid
flowchart LR
  IN["Schema DDL + migration + workload<br/>(or a public GitHub PR URL)"] --> PR[ProfilerAgent]
  PR --> SE["SeederAgent<br/>generate_series() in PGlite"]
  SE --> BL["Baseline<br/>EXPLAIN ANALYZE + SHA-256 digests"]
  BL --> LA["LockAuditorAgent<br/>libpg-query AST lock rules"]
  LA --> OP[OptimizerAgent]
  OP --> G{"3 deterministic gates"}
  G -- "REJECTED + diagnostic (max 3 iterations)" --> OP
  G -- "VERIFIED (or best partial proof)" --> SY["SynthesisAgent<br/>PR review + permalink"]
```

1. **Profile:** the workload is parsed with PostgreSQL's own grammar (`libpg-query`) into READ and WRITE queries, tables, predicates and foreign keys.
2. **Seed:** a fresh PGlite instance in a worker thread gets realistic data: 50k rows in the largest table by default, foreign keys skewed toward hot parents, realistic NULL fractions, then `VACUUM ANALYZE`.
3. **Baseline:** every query is measured on the seeded schema before the migration, and the READ result-set digests are recorded as the ground truth.
4. **Lock audit:** every statement is classified by lock level and blast radius.
5. **Optimize:** the model picks the index set and query rewrites. A deterministic assembler writes the expand / contract / rollback SQL, so the patch is lock-safe by construction.
6. **Verify:** the three gates run in a sandbox restored from the seeded snapshot. A failure sends the exact numbers back to step 5.
7. **Synthesize:** a ready-to-paste PR review, a downloadable SQL bundle and a `/reports/[id]` permalink.

Every step streams live to the UI over Server-Sent Events.

**Agents and models.** Three providers share the work: Gemini, OpenAI and Anthropic, with DeepSeek as an optional fourth. Each agent has a lead (by default Gemini for the Profiler, OpenAI for the LockAuditor and the Optimizer, Anthropic for the Seeder and the Synthesizer) and the others back it up. Calls use AI SDK 7.1 `generateText` + `Output.object` with Zod 4 schemas. A provider error (401, 429, 503, timeout), an object that fails the schema, or an answer the agent's own check rejects moves the call to the next provider, and the trace records why. What fails hard is skipped for the rest of that audit: the whole provider for a rejected key, an empty balance or an unreachable host, only that model for a quota, an unknown model or a timeout (the provider's fast model can then stand in for its reasoning model as a last resort). With the server's own keys the outage is remembered for a few minutes, so the next audits skip it too, and `/api/health` lists what is resting. When a gate rejects a patch, the next Optimizer iteration is led by the next provider, so the retry comes from a different model. When every provider fails, or no key is configured, the deterministic engine answers. Any subset of the keys works.

## Screenshots

Both screens show the recorded 3-iteration LLM self-correction run of the SaaS analytics preset. The images follow your GitHub theme.

<table>
  <tr>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/playground-dark.png">
        <img src="docs/screenshots/playground-light.png" alt="Audit playground: SQL inputs and write-budget selector on the left; the 5-agent audit run, 3 gate verdicts, self-correction banner and tool trace on the right.">
      </picture>
    </td>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/report-dark.png">
        <img src="docs/screenshots/report-light.png" alt="Proof report: verdict badge, Download .sql and Copy PR comment actions, executive summary, four headline figures and the three gate verdicts.">
      </picture>
    </td>
  </tr>
  <tr>
    <td valign="top"><strong>Audit playground</strong> (<code>/playground</code>). Paste the schema, migration and workload, or import a public pull request, choose Gate 3's write budget, then watch each agent, gate verdict and tool call arrive live.</td>
    <td valign="top"><strong>Proof report</strong> (<code>/reports/[id]</code>). Headline figures, gate verdicts, self-correction loop timeline &amp; query rewrites, <code>EXPLAIN</code> plans, downloadable zero-downtime SQL bundle, and SHA-256 receipts.</td>
  </tr>
</table>

## Recorded results

The three built-in presets were recorded by the real engine with live LLM agents (`scripts/generate-showcase.mts --llm`). The landing page, `/scenarios` and the preset permalinks display these recordings. Timings are measurements and vary slightly between machines and runs.

| Preset | Read (target query) | Speedup | Write cost (budget) | Lock hazards | Rows seeded | Iterations & models |
| --- | --- | --- | --- | --- | --- | --- |
| E-Commerce Flash Sale Lock Disaster | 5.445 → 0.316 ms | 17.2x | +31.8% (budget +75%) | 3 → 0 | 55,000 | 1 (`gemini-4-hydrogen`, `deepseek-v4-flash`, `gpt-6-luna`, `gpt-6.1-sol` · 8,169 tok) |
| Multi-Tenant SaaS Analytics Bottleneck | 18.929 → 7.762 ms | 2.4x (−85.7% buffers) | +2.2% (budget +25%) | 4 → 0 | 40,025 | 3 · Iter 1 rejected (+92.2%), Iter 2 rejected (+51.1%), Iter 3 verified query-rewrite only (15,506 tok) |
| Fintech Ledger Migration | 1.936 → 0.050 ms | 38.7x | +47.8% (budget +75%) | 2 → 0 | 30,000 | 1 (`gpt-6-luna`, `deepseek-v4-flash`, `gpt-6.1-sol` · 6,755 tok) |

Without LLM keys, the same closed loop runs in deterministic mode in ~4–7 s per audit on a laptop (seeding takes 170–620 ms).

## Quick start

**Requirements:** Node.js **22.5 or newer** (the report store uses `node:sqlite`; older versions fall back to an in-memory store) and npm.

```bash
npm install
cp .env.example .env.local   # optional: every value has a default
npm run dev
```

Open <http://localhost:3000>. Pick a preset in the **Playground** and press **Run audit**, or paste your own schema, migration and workload. You can also import a public GitHub pull request.

| Script | What it does |
| --- | --- |
| `npm run dev` | Development server (Turbopack) |
| `npm run build` | Production build |
| `npm start` | Production server (honours `PORT`) |
| `npm run typecheck` | `tsc --noEmit` |
| `npm test` | 69 unit & end-to-end tests (provider routing, optimizer loop, column type changes under live writes, synthesis anti-hallucination guard, PR importer/HTTP hardening, CI CLI, and live PGlite sandbox audits; no API key needed) |
| `npm run audit:ci -- ...` | Standalone CI/CLI audit (no running server or external DB required); exits `0` on verified, `1` on partial, `2` on input error |
| `npx tsx scripts/generate-showcase.mts [--llm] [--budget=N] [presetId]` | Re-records the preset runs into `src/lib/showcase/*.json` |

## CI & GitHub Actions

SchemaPilot also runs as a standalone CLI inside CI with **no external database or running web server** — PGlite boots in-process inside the runner:

```bash
# Audit local SQL files and export the PR review + runnable SQL bundle (rollback commented out)
npm run audit:ci -- \
  --schema db/schema.sql \
  --migration db/migrations/0042.sql \
  --workload queries/hot.sql \
  --budget 50 \
  --out-md schemapilot-review.md \
  --out-sql schemapilot-patch.sql

# Or audit a public GitHub PR directly (add --llm to use configured provider keys)
npm run audit:ci -- --pr https://github.com/owner/repo/pull/42 --budget 25 --out-md review.md
```

Exit codes: `0` when all 3 gates pass (`verified`), `1` when the migration fails one or more gates (`partial`, blocking merge), and `2` on invalid SQL or input errors. See [`docs/examples/schemapilot-pr.yml`](docs/examples/schemapilot-pr.yml) for a copy-paste GitHub Actions workflow that runs on every `*.sql` pull request, posts the proof comment via `gh pr comment`, and uploads the verified patch artifact.

### Writing a workload

The workload is plain SQL: up to 8 `SELECT` / `INSERT` / `UPDATE` / `DELETE` / `MERGE` statements. A comment of the form `-- [READ Q1] label` or `-- [WRITE W1] label` names a query. Without one, ids are assigned automatically. The statement type always comes from the AST, never from the label. Queries are executed and measured, so use literal values, not `$1` placeholders. A query that can run neither on the current schema nor on the migrated one (a misspelled table, a placeholder) is rejected as an input error before the audit starts. The workload may also be left empty: the audit then covers lock safety, the migrated data and the rollback, and reports no speedup.

```sql
-- [READ Q1] Customer order history
SELECT id, status, total_cents FROM orders
WHERE customer_id = 42 ORDER BY created_at DESC LIMIT 20;

-- [WRITE W1] Checkout
INSERT INTO orders (customer_id, status, total_cents) VALUES (42, 'pending', 1999);
```

## Configuration

Every setting is optional and read from the environment. [`.env.example`](.env.example) lists all of them with comments. The most important:

| Variable | Default | Purpose |
| --- | --- | --- |
| `GOOGLE_GENERATIVE_AI_API_KEY` | – | Gemini key |
| `OPENAI_API_KEY` | – | OpenAI key |
| `ANTHROPIC_API_KEY` | – | Anthropic key (`sk-ant-…`) |
| `DEEPSEEK_API_KEY` | – | DeepSeek key (optional: backs the others up) |
| `SP_LLM_MODE` | `auto` | `off` forces the deterministic engine |
| `SP_LLM_ROUTING` | `profiler=google,seeder=anthropic,lock_auditor=openai,optimizer=openai,synthesizer=anthropic` | Lead provider per agent; the others back it up |
| `SP_MODEL_*` | `gemini-4-hydrogen`, `gemini-4-neon`, `gpt-6-luna`, `gpt-6.1-sol`, `claude-haiku-5-5`, `claude-opus-5-6`, `deepseek-v4-flash`, `deepseek-v4-pro` | Fast / reasoning model per provider |
| `SP_RATE_LIMIT_PER_HOUR` | `10` | Guest audits per IP per hour |
| `SP_BYOK_RATE_LIMIT_PER_HOUR` | `60` | Audits per IP per hour with an `x-byok-key` |
| `SP_MAX_CONCURRENT_AUDITS` | `2` | Concurrent audits (~500 MB each at peak) |
| `SP_MAX_QUEUED_AUDITS` | `12` | Audits waiting for a sandbox |
| `SP_AUDIT_TIMEOUT_MS` | `360000` (`270000` on Vercel) | Hard cap per audit |
| `SP_STREAM_BUDGET_MS` | `0` = none (`285000` on Vercel) | Cap for one streaming `POST /api/audits` request, queue wait included |
| `SP_WRITE_BUDGET_PCT` | `75` | Default Gate 3 write-cost budget (see [below](#the-three-gates)); an audit can bring its own |
| `SP_DEFAULT_ROWS` | `50000` | Rows in the largest table (capped at 60k) |
| `SP_STATEMENT_TIMEOUT_MS` | `15000` | Per-call sandbox watchdog |
| `SP_DB_PATH` | `.data/schemapilot.db` | SQLite file for saved reports |
| `SP_TRUSTED_PROXY_HOPS` / `SP_CLIENT_IP_HEADER` | `1` / – | How the client IP is read behind a proxy |
| `GITHUB_TOKEN` | – | Raises GitHub's API limit from 60 to 5,000 requests/hour |

## HTTP API

All endpoints return JSON. Errors have the shape `{ "error": { "code": "...", "message": "..." } }`.

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/api/presets` | The built-in scenarios with their SQL and recorded report ids |
| `POST` | `/api/github/pr-diff` | `{ "prUrl": "https://github.com/owner/repo/pull/123" }` returns migration, schema and workload SQL extracted from a public PR |
| `POST` | `/api/audits` | Validates and queues an audit. With `Accept: text/event-stream` the response is the run's event stream; otherwise `202` with stream and report URLs |
| `GET` | `/api/audits/{id}/stream` | Server-Sent Events of a run started with the `202` form (resumable, single server only) |
| `GET` | `/api/audits/{id}` | Status of a live run or a saved report |
| `DELETE` | `/api/audits/{id}` | Cancels a queued or running audit |
| `GET` | `/api/health` | PGlite probe, SQL parser, LLM providers, queue and limits (`?deep=1` re-probes PGlite) |

### Running an audit

```bash
curl -s -X POST http://localhost:3000/api/audits \
  -H 'content-type: application/json' \
  -d '{
    "schemaSql": "CREATE TABLE orders (id bigserial PRIMARY KEY, customer_id bigint NOT NULL, status text NOT NULL, total_cents int NOT NULL, created_at timestamptz NOT NULL DEFAULT now());",
    "migrationSql": "CREATE INDEX idx_orders_customer ON orders (customer_id);",
    "workloadSql": "SELECT id, status FROM orders WHERE customer_id = 42 ORDER BY created_at DESC LIMIT 20;"
  }'
```

```json
{
  "auditId": "AfYvWHffASH0",
  "status": "running",
  "queuePosition": 0,
  "title": "Custom migration audit",
  "presetId": null,
  "llm": { "source": "deterministic", "provider": null },
  "streamUrl": "/api/audits/AfYvWHffASH0/stream",
  "statusUrl": "/api/audits/AfYvWHffASH0",
  "reportUrl": "/reports/AfYvWHffASH0"
}
```

That exact request finishes as `verified` in one iteration. `Q1` goes from 1.76 ms before the migration to 0.10 ms after it (17.2x). The patch keeps the migration's index but builds it `CONCURRENTLY`, so writes are never blocked during the build.

Optional body fields are `presetId`, `prUrl` and `writeBudgetPct` (an integer from 10 to 200: this audit's Gate 3 write budget, in place of the server's default). Each SQL field is limited to 50 KB. Invalid SQL is rejected before anything runs, with `400 invalid_sql` and the offending field, line and column.

To use your own LLM key for one audit, send it in the `x-byok-key` header (`AIza…` for Gemini, `sk-ant-…` for Anthropic, `sk-…` for OpenAI or DeepSeek). OpenAI and DeepSeek keys share the `sk-` prefix, so name the provider in `x-byok-provider` (`gemini`, `openai`, `anthropic` or `deepseek`); without it a plain `sk-` key is treated as OpenAI.

### Streaming

The playground uses the stream form: the same `POST /api/audits` with `Accept: text/event-stream` (or `?stream=1`) answers with the run's Server-Sent Events instead of `202`.

```bash
curl -N -X POST http://localhost:3000/api/audits   -H 'content-type: application/json'   -H 'accept: text/event-stream'   -d @audit.json
```

The first frame is `event: accepted`, carrying the same JSON as the `202` body. Each later event is a JSON `data:` line with a sequence number as its SSE `id`. Event types are `audit_started`, `queued`, `stage_changed`, `agent_status`, `agent_thought`, `tool_executed`, `gate_verdict`, `retry_triggered`, `telemetry`, and finally `audit_completed` or `audit_error`. In this form `audit_completed` also carries the full `report`.

Closing the connection cancels the audit. The audit and its events share one request, so this form also works on serverless hosts.

With the `202` form, follow the run at its `streamUrl`:

```bash
curl -N http://localhost:3000/api/audits/AfYvWHffASH0/stream
```

A reconnect with `Last-Event-ID` (or `?after=<seq>`) replays only the missed events. Once the run has ended and everything has been delivered, the endpoint answers `204` so `EventSource` stops retrying. The run lives in the server's memory, so every request has to reach the same process (a single long-running server).

In both forms, a request refused before the audit starts (validation, rate limit, full queue) gets a JSON error with one of the status codes below.

### Status codes

| Status | Codes |
| --- | --- |
| `400` | `invalid_json`, `invalid_request`, `invalid_sql`, `invalid_byok_key`, `invalid_pr_url` |
| `403` | `github_forbidden` (private or blocked repository) |
| `404` | `not_found`, `pr_not_found` |
| `409` | `already_finished` (cancelling a finished audit) |
| `413` | `payload_too_large`, `input_too_large` |
| `429` | `rate_limited` (with `Retry-After` and `X-RateLimit-*` headers) |
| `502` / `503` | `github_*` upstream errors, `sandboxes_busy` (queue full) |

## The three gates

| Gate | What must hold |
| --- | --- |
| **1 · Lock & Rollback** | No blocking lock in the expand, contract or rollback SQL (AST rules). The patch then runs live, expand → contract, with table-rewrite detection. The migration's intent must still be covered (a `UNIQUE` index can never be traded for write cost), and the rollback is replayed and must restore the seeded schema and data, including rows written after a column swap. |
| **2 · SHA-256 Equivalence** | Every READ returns identical rows (SHA-256 over canonically sorted result sets) for the migration as written and for the patch. WRITE receipts (success + affected rows) and table fingerprints must match too, and every WRITE must also succeed between the expand and contract phases. |
| **3 · Read/Write Tradeoff** | Median of 3 `EXPLAIN (ANALYZE, BUFFERS)`, taken before and after the patch in the same sandbox: the target READ is ≥ 1.5x faster **or** touches ≥ 30% fewer buffers, and no other READ slows by more than 25%. WRITEs replay as 500-row batches, bracketed before / after / after-rollback in the same sandbox. Their per-row executor cost may rise by at most **+75%**. |

**About the write budget.** The original spec said "+25%" for statement latency. SchemaPilot measures executor-level cost per row, which leaves out parsing, commit, WAL flush and network. At that level the relative cost of an index is far larger: one index that is genuinely needed measures +25–40% on a table that already has several indexes, and +50–60% on a narrow table with only a primary key. Four overlapping indexes measure +90–100%. A 75% budget admits one well-chosen index anywhere and still rejects redundant index sets. Tune the default with `SP_WRITE_BUDGET_PCT`, or set it per audit: the playground offers +25%, +50% and +75%, and the API takes `writeBudgetPct`. The optimizer plans against the same budget Gate 3 enforces, so a tighter one makes it pick lighter indexes, and when a patch still measures over the budget the gate rejects it and the loop tries again.

If no iteration passes every gate, the audit ends with a **partial proof**: the best iteration, clearly labelled, with the gates it failed.

## Project structure

```
src/
├── app/
│   ├── api/                  # Route handlers (audits, stream, presets, PR import, health)
│   ├── playground/           # Live audit console
│   ├── scenarios/            # Preset gallery
│   ├── architecture/         # Engineering deep-dive + live /api/health panel
│   └── reports/[id]/         # Shareable proof reports
├── components/               # UI (landing, playground, architecture, shared)
├── lib/                      # Shared types, presets, SSE event contract, recorded showcases
└── server/
    ├── agents/               # Profiler, Seeder, LockAuditor, Optimizer, Synthesizer
    ├── engine/               # Deterministic engine: seeder, lock rules, advisor, rewrites, gates
    ├── llm/                  # Provider routing (Gemini, OpenAI, Anthropic, DeepSeek) with structured output
    ├── orchestrator/         # Closed loop, run registry/queue, report assembly
    ├── sandbox/              # PGlite worker thread + watchdog client
    ├── sql/                  # libpg-query parsing and workload analysis
    ├── github.ts             # Public PR import
    ├── rate-limit.ts         # Sliding-window limiter
    ├── store.ts              # SQLite report store
    └── health.ts             # Health snapshot
scripts/
├── ci-audit.mts              # Standalone CI/CLI migration auditor
├── generate-showcase.mts     # Records the preset runs
└── vercel-env-push.mjs       # Pushes local secrets to Vercel
docs/
├── examples/schemapilot-pr.yml # Copy-paste GitHub Actions PR workflow
└── screenshots/              # Images used in this README
```

## Deployment

SchemaPilot is a single Next.js 16.5 app. It runs as a long-lived Node.js server, or as Vercel functions using the stream form of the API.

### Long-lived server (Railway, Render, Fly.io, a VM)

1. Build with `npm run build` and start with `npm start`. `next start` listens on `PORT`.
2. Mount a persistent volume and point `SP_DB_PATH` at it. Otherwise saved reports disappear on redeploy.
3. Plan about 500 MB of RAM per concurrent audit on top of ~100 MB for the idle app. Measured peaks are ~630 MB with one audit and ~1 GB with two (`SP_MAX_CONCURRENT_AUDITS`, default 2), so give the default setting at least 2 GB.
4. Behind a proxy, set `SP_TRUSTED_PROXY_HOPS` (or `SP_CLIENT_IP_HEADER`) so rate limiting sees real client IPs.
5. Optionally add the LLM keys and `GITHUB_TOKEN`.

### Vercel

The playground runs each audit inside one streaming `POST /api/audits` request, so an audit fits in a single function invocation:

- The route sets `maxDuration = 300`, the Hobby maximum. On Vercel (`VERCEL=1`) an audit is capped at 270 s and the request at 285 s, so the client gets an `audit_error` before the platform cuts the connection.
- The filesystem is read-only, so the report store falls back to memory and lasts only as long as one function instance. The browser that ran an audit keeps its last 10 reports in `localStorage`, and `/reports/{id}` and "Re-run" fall back to that copy. Anyone else opening that link sees "Report not found". The recorded preset reports always work.
- The queue, the rate limits and the `202` + `GET …/stream` form are per instance. Requests can land on different instances, so use the stream form there.
- A function has 2 GB of memory, enough for the default two concurrent audits per instance.
- `next.config.ts` traces the PGlite worker and PGlite's runtime files into the functions, because they are loaded by path and the bundler can't see them.

Measured on a Vercel preview: PGlite boots cold in ~3.9 s, and the SaaS preset finished `verified` in ~16 s. Shared function CPUs make timings noisier than a dedicated machine, so a write cost close to the 75% budget can pass on one run and fail on the next.

## Security & privacy

- SchemaPilot never connects to your database. It only sees the SQL you paste or import.
- A BYOK key travels only in the `x-byok-key` header of one audit request. It is never logged, stored on disk or written into reports.
- Every audit runs in its own in-memory PGlite instance, which is closed when the audit ends.
- Input is capped (50 KB per field, 8 workload statements), and SQL is parsed before anything executes.

## Limitations

- PGlite ships PostgreSQL's contrib extensions (`pg_trgm`, `citext`, `uuid-ossp`, `pgcrypto`, `hstore`, `ltree` and more), but **not pgvector or PostGIS**. Schemas that depend on them can't be audited yet.
- The advisor doesn't yet design JSONB expression indexes or `IS NULL` partial-index predicates.
- Numbers in LLM-written summaries are checked against the measurements, but qualitative claims are not.
- Rate limits live in process memory: they reset on restart and aren't shared across instances.
- On serverless hosts a finished audit's report survives only in the browser that ran it (see [Vercel](#vercel)).
- PR import works with public repositories only. Without `GITHUB_TOKEN` the server is limited to 60 GitHub API requests per hour.

## License

[MIT](LICENSE)
