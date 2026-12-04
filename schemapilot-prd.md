# Product Requirements Document (PRD): SchemaPilot

**Tagline:** *The Autonomous PostgreSQL Migration & Workload Guard that Proves Its Fixes.*  
**Target Competition:** [Zyrelyx Global AI Hackathon (Devpost)](https://zyrelyx-global-ai-hackathon.devpost.com/)  
**Deadline:** 7 Desember 2026, 12:00 WIB (GMT+7)  
**Document Version:** 1.2 (Verified Dec 2026 Tech Stack + Superteam.fun Lightweight 3D Cosmic Design System)  
**Last Updated:** 5 Desember 2026  

---

## 1. Executive Summary

**SchemaPilot** adalah aplikasi web full-stack *autonomous SaaS* berbasis **multi-agent orchestration** yang mengaudit migrasi database PostgreSQL dan *SQL workload* (read + write), mensimulasikannya pada **sandbox PostgreSQL nyata yang terisolasi (`PGlite`)** dengan puluhan ribu baris data sintetis berdistribusi *skewed*, lalu menulis ulang migrasi *zero-downtime* serta optimasi query/index **yang dibuktikan secara deterministik**.

Berbeda dari *AI SQL wrapper* yang sekadar menebak saran `CREATE INDEX` lewat satu prompt, setiap patch yang dihasilkan **SchemaPilot** wajib lolos **3 Deterministic Verification Gates (Non-LLM)** sebelum dinyatakan lulus:
1. **Gate 1 — Lock & Zero-Downtime Safety Gate:** Mendeteksi bahaya *production lock* (`ACCESS EXCLUSIVE`) dan memverifikasi migrasi *Expand-Contract* + *Rollback* benar-benar dapat dieksekusi tanpa error.
2. **Gate 2 — Semantic Result-Set Equivalence Gate:** Menjalankan query *before* dan *after* pada snapshot data yang identik lalu membandingkan **SHA-256 canonical rowset hash** — menjamin optimasi tidak mengubah hasil data sebaris pun (0% *semantic drift*).
3. **Gate 3 — Scale Benchmark & Read/Write Tradeoff Gate:** Mengukur `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` nyata pada 25.000–50.000 baris sintetis untuk membuktikan percepatan *read* & penurunan *buffer reads*, sekaligus memastikan penambahan index tidak menyebabkan regresi *write latency* melewati ambang batas.

Jika salah satu gate menolak (*REJECTED*), orchestrator secara otomatis mengirimkan *diagnostic feedback* deterministik kembali ke **Optimizer Agent** untuk melakukan *self-correction* (maksimal 3 iterasi) hingga **VERIFIED PASS**.

---

## 2. Keselarasan dengan Rubrik Penjurian Zyrelyx

| Kriteria Penjurian | Bobot | Strategi Kemenangan SchemaPilot |
| :--- | :---: | :--- |
| **Technical Architecture & Engineering Depth** | **35%** | Stateful multi-agent orchestrator (5 specialized agents) + 3 deterministic non-LLM verification gates + ephemeral PostgreSQL (`PGlite`) execution + Zod strict schemas + model fallback & retry + live SSE telemetry trace. |
| **Innovation & Originality** | **25%** | Mengisi celah kosong kompetitor (belum ada *DB Migration & Workload Proof Sandbox*); menggabungkan *zero-downtime lock analysis*, *result-set SHA-256 equivalence proof*, dan *read-vs-write index tradeoff* dalam *closed-loop execution*. |
| **Real-World Utility & Scalability** | **25%** | Menyelesaikan 2 ketakutan nyata engineer: *production downtime* akibat migrasi mengunci tabel dan query lambat saat skala membesar. Mendukung input **GitHub PR URL**, custom SQL, dan 3 skenario produksi 1-klik. |
| **Execution & Demo Clarity** | **15%** | Live URL tanpa *login wall* (Zero-Friction Guest Mode), visualisasi *Live Agent DAG*, *Before vs After EXPLAIN Tree*, export komentar PR siap pakai, dan video walkthrough < 3 menit yang memperlihatkan siklus *Reject → Self-Correct → Verified Pass*. |

---

## 3. Problem Statement & Target Users

### Masalah Nyata
1. **Production Migration Locks:** Perubahan skema yang tampak sepele (`ALTER TABLE ... ADD COLUMN ... DEFAULT`, `CREATE INDEX` tanpa `CONCURRENTLY`, `ADD CONSTRAINT` tanpa `NOT VALID`, perubahan tipe kolom) sering memicu `ACCESS EXCLUSIVE` lock dan melumpuhkan trafik produksi.
2. **Blind Query Optimization:** Developer atau single-prompt LLM sering menyarankan index tanpa menguji pada volume data realistis, tanpa mengecek `EXPLAIN (ANALYZE, BUFFERS)`, atau tanpa sadar memperlambat operasi `INSERT/UPDATE` (*write amplification*).
3. **Silent Semantic Hallucination:** Saat LLM menulis ulang SQL yang kompleks (`LEFT JOIN`, `GROUP BY`, `NULL` handling, subquery), query baru sering tampak lebih cepat padahal menghasilkan baris data yang berbeda!

### Target Users
* Backend & Full-Stack Engineers yang membuat atau me-review PR migrasi database (Prisma, Drizzle, TypeORM, Alembic, raw SQL).
* Database Reliability Engineers (DBRE) & Tech Leads yang butuh *automated PR guard* sebelum deploy.
* Startup engineering teams tanpa DBA khusus.

---

## 4. Product Scope (MVP 59 Jam vs. Out of Scope)

### In-Scope (Wajib Selesai Sebelum Deadline)
* **Zero-Friction Guest Demo Mode (Tanpa Login):** 3 skenario bencana produksi 1-klik yang langsung berjalan di live deployment.
* **Custom Input & GitHub PR Fetcher:** Pengguna dapat memasukkan Schema DDL + Proposed Migration + Workload Queries (Read & Write), atau menempelkan **URL GitHub Pull Request publik** untuk menarik file `.sql` / migrasi secara otomatis.
* **Multi-Agent Closed-Loop Engine (5 Agents + 3 Deterministic Gates):** Berjalan penuh di backend dengan *ephemeral `PGlite` PostgreSQL sandbox* per sesi.
* **Live Agent Execution Trace (SSE):** Timeline/DAG real-time yang menampilkan status agent, *tool calls*, payload JSON, durasi, pemakaian token, dan momen *Gate Rejection → Retry*.
* **Proof Dashboard:**
  * Perbandingan metrik *Before vs After* (Execution Time `ms`, Planning Time, Shared Buffers Read/Hit, Speedup Multiplier, Write Overhead `%`).
  * Visualisasi *Query Execution Plan Tree* (`Seq Scan` merah → `Index Scan` / `Index Only Scan` hijau).
  * Laporan *Lock Safety Audit* + script **Expand-Contract Zero-Downtime Migration** + **Rollback Script**.
  * Bukti **Result-Set SHA-256 Equivalence** (row count + hash identik).
  * **1-Click Export:** Copy GitHub PR Review Markdown, Download `.sql` migration bundle, dan Shareable Report Permalink (`/reports/[id]`).
* **BYOK Fallback:** Opsi opsional memasukkan API key sendiri jika kuota demo server sedang kena *rate limit*.

### Out-of-Scope (Jangan Dikerjakan di MVP 59 Jam)
* Koneksi langsung ke production database eksternal lewat TCP/SSH tunnel (risiko keamanan & kompleksitas tinggi).
* User authentication / billing / Stripe / organization RBAC.
* Support database selain PostgreSQL (MySQL/MSSQL/Oracle).
* GitHub App OAuth webhook auto-commenter (cukup **fetch public PR diff via GitHub REST API + 1-click Copy PR Comment Markdown**).

---

## 5. User Flows & Preset Skenario Demo

### 3 Preset Skenario Produksi (Dirancang untuk "Wow Moment" Juri)

| # | Nama Preset | Masalah yang Disimulasikan | Bukti yang Diharapkan Setelah Audit |
| :-: | :--- | :--- | :--- |
| **1** | **E-Commerce Flash Sale Lock Disaster** | Migrasi menambahkan `NOT NULL` constraint + `CREATE INDEX` tanpa `CONCURRENTLY` pada tabel `orders` (50.000 baris), disertai query filter status + rentang tanggal yang memicu `Seq Scan`. | Lock hazard terdeteksi → ditulis ulang ke **Expand-Contract + `NOT VALID` + `CONCURRENTLY`**; query speedup **> 30x–80x**, SHA-256 hasil identik, rollback lolos. |
| **2** | **Multi-Tenant SaaS Analytics Bottleneck** | Dashboard query memakai *correlated subquery* + filter `tenant_id, created_at` tanpa *composite index*, sementara endpoint ingest melakukan banyak `INSERT` ke `events` (40.000 baris). | Subquery ditulis ulang ke `JOIN`/window/CTE + composite partial index; *read latency* turun drastis sambil membuktikan *write overhead* `INSERT` tetap **< 20%** (menolak index berlebihan!). |
| **3** | **Fintech Ledger Unsafe Column Migration** | Migrasi mengubah tipe `amount INTEGER → NUMERIC(18,2)` secara langsung + menambahkan `CHECK` constraint tanpa validasi bertahap pada tabel `ledger_entries` (30.000 baris) + query agregasi saldo lambat. | Deteksi table-rewrite `ACCESS EXCLUSIVE` lock → rencana migrasi 3-tahap *zero-downtime* (Expand → Backfill batched → Contract) + rollback script terverifikasi + optimasi agregasi lolos hash check. |

---

## 6. Full-Stack Architecture & Tech Stack

### Jawaban Arsitektur: Kenapa Tetap Full-Stack (Frontend + Backend)?
Aplikasi ini **wajib full-stack** karena:
1. **Keamanan API Key & Rate Limiting:** Juri bisa langsung menguji tanpa login/API key sendiri, sementara LLM key tersimpan aman di server dengan proteksi rate-limit per IP & fallback model.
2. **Server-Side Closed-Loop Execution:** Orkestrator multi-agent dan **ephemeral `PGlite` PostgreSQL sandbox** berjalan di runtime Node.js backend yang sama — agent dapat memanggil tool SQL berulang kali dalam satu siklus deterministik tanpa jeda bolak-balik ke browser.
3. **Real-Time SSE Streaming & Persistence:** Backend mengalirkan event orkestrasi secara *real-time* via **Server-Sent Events (SSE)** dan menyimpan laporan audit ke database ringan agar punya *shareable URL* (`/reports/[id]`).

> **Strategi Kecepatan 59 Jam:** Gunakan **Unified Full-Stack TypeScript Monolith (Next.js App Router)** — 1 repository, 1 bahasa (TypeScript), shared Zod schema antara frontend dan backend, tanpa repot mengelola 2 repo atau CORS.

### System Architecture Diagram

```mermaid
flowchart TD
    User["User / Judge Browser (React UI)"]
    
    subgraph App["Unified Full-Stack Next.js App (Node.js Runtime on Railway/Render)"]
        UI["Frontend Workspace\n(SQL Editor, Live DAG Trace, EXPLAIN Diff, PR Export)"]
        API["Backend API Layer\n(POST /api/audits, SSE Stream, GitHub PR Fetcher, Rate Limiter)"]
        
        subgraph Orch["Stateful Multi-Agent Orchestrator"]
            A1["1. Profiler Agent"]
            A2["2. Chaos Seeder Agent"]
            A3["3. Lock Auditor Agent"]
            A4["4. Optimizer & Patch Agent"]
            A5["5. Synthesis & PR Agent"]
        end
        
        subgraph Gates["Deterministic Non-LLM Proof Engine"]
            G1["Gate 1: AST/Rule Lock & Rollback Verifier"]
            G2["Gate 2: SHA-256 Result-Set Equivalence"]
            G3["Gate 3: EXPLAIN (ANALYZE, BUFFERS) Tradeoff"]
        end
        
        PG["Ephemeral PGlite Sandbox\n(Isolated In-Memory PostgreSQL per Run)"]
        Store["Report Store\n(SQLite / Postgres for Shareable Permalinks)"]
    end
    
    LLM["LLM Providers (Dec 2026)\n(Primary: Gemini 4 Hydrogen / Neon | Fallback: GPT-6 Luna / 6.1 Sol)"]
    GH["GitHub Public REST API\n(PR Diff Fetcher)"]

    User <-->|"HTTP / SSE Stream"| UI
    UI <-->|"JSON / SSE Events"| API
    API --> GH
    API --> Orch
    Orch <-->|"Structured Outputs (Zod)"| LLM
    Orch <-->|"SQL Tools"| PG
    Orch --> Gates
    Gates <-->|"Execute & Verify"| PG
    Gates -->|"REJECTED (Diagnostic Feedback, Max 3x)"| A4
    Gates -->|"VERIFIED PASS"| A5
    A5 --> Store
    API --> Store
```

### Recommended Tech Stack (Verified Latest Stable — Desember 2026)

| Layer | Teknologi & Versi Terbaru (Des 2026) | Alasan Pemilihan (Optimal untuk 59 Jam) |
| :--- | :--- | :--- |
| **Framework Full-Stack** | **Next.js `16.5.0` (App Router) + React `19.3.1` + TypeScript `7.0.x`** *(atau versi terbaru kompatibel Next 16.5)* | Satu repo monolith untuk Frontend React + Backend API Route Handlers & SSE dalam 1 codebase, *shared* Zod schema, nol drama CORS. |
| **UI & Styling** | **Tailwind CSS `4.3.5` + `shadcn/ui` (`@latest`) + `lucide-react` `1.87.0`** | CSS-first v4 + komponen aksesibel modern; mudah menerapkan palet kosmik `#040507`, border hairline 1px, dan efek glow ala `superteam.fun`. |
| **3D & Animasi Smooth (60fps)** | **`gsap` `3.15.1` + `@gsap/react` `2.1.2` + `motion` `14.14.0` + Pure CSS 3D (`perspective` / `preserve-3d`)** | Mengikuti rahasia ringan `superteam.fun` (**0 heavy WebGL `<canvas>` bloat**): animasi split-text GSAP, spring 3D card tilt, CSS 3D isometric PostgreSQL core, 3-layer CSS starfield, dan metallic specular sheen yang terkunci 60fps. |
| **Code Editor & Diff** | **CodeMirror 6 / Monaco (`@monaco-editor/react` `@latest`)** | Syntax highlighting SQL + side-by-side diff untuk migrasi *Before vs After*. |
| **Visualisasi DAG & Chart** | **`@xyflow/react` `13.0.3` (atau Custom SVG DAG) + `recharts` `3.11.3`** | Visualisasi live node multi-agent, *EXPLAIN plan tree*, dan grafik *Read vs Write* latency. |
| **PostgreSQL Sandbox** | **`@electric-sql/pglite` `0.6.1` (Server-Side Node.js)** | **PostgreSQL asli** dalam WASM in-memory; 1 instance terisolasi per audit, nol risiko korupsi DB antar-juri, nol biaya container tambahan. |
| **SQL Parser / Static Analyzer** | **`pgsql-ast-parser` / `libpg-query` + Deterministic Lock Rule Engine** | Analisis AST SQL deterministik untuk mendeteksi lock berbahaya tanpa bergantung pada opini LLM semata. |
| **LLM SDK & Structured Output** | **Vercel AI SDK `ai` `7.1.0` + `@ai-sdk/google` `4.0.132` + `@ai-sdk/openai` `4.0.128` + `zod` `4.6.7`** | Menggunakan API modern AI SDK 6/7+: `generateText({ output: Output.object({ schema }) })` *(menggantikan `generateObject` yang sudah deprecated)* — bisa menggabungkan structured output & tool calling secara unified. |
| **Persistence (Laporan)** | **SQLite (`better-sqlite3` / `node:sqlite` + Drizzle ORM `@latest`)** | Menyimpan histori audit & *shareable report links* (`/reports/[id]`) tanpa setup database eksternal tambahan. |
| **Deployment** | **Railway (Recommended) atau Render (Web Service)** | Menjalankan long-lived Node.js server — **penting** untuk menghindari timeout pendek (10–60 detik) pada serverless gratis saat streaming SSE + seeding 50k baris + loop multi-agent! |

*(Alternatif bila lebih nyaman Python: Frontend Next.js di Vercel + Backend FastAPI + ephemeral PostgreSQL container di Railway. Namun unified Next.js 16.5 + `PGlite` jauh lebih cepat dirakit dan lebih tahan banting untuk deadline 59 jam.)*

---

## 7. Multi-Agent Orchestration & Verification Gates

### State Machine Lifecycle

```mermaid
stateDiagram-v2
    [*] --> Profiling: Submit Schema + Migration + Workload
    Profiling --> Seeding: ProfilerAgent extracts tables & workload
    Seeding --> BaselineBenchmark: SeederAgent populates 25k-50k skewed rows in PGlite
    BaselineBenchmark --> LockAudit: Run Baseline EXPLAIN + Hash Result Sets
    LockAudit --> Optimizing: LockAuditor + Rule Engine flags hazards & bottlenecks
    Optimizing --> VerificationGates: OptimizerAgent proposes Expand-Contract + Rewrites + Indexes
    
    VerificationGates --> Optimizing: REJECTED (attempt < 3)\nFeed exact Postgres error / Lock / Hash / Tradeoff diff
    VerificationGates --> Synthesizing: VERIFIED PASS (All 3 Gates Passed)
    VerificationGates --> Synthesizing: Max Retries Reached (Report Partial Proof transparently)
    
    Synthesizing --> Completed: Save Report + Stream Final PR Bundle
    Completed --> [*]
```

### Spesifikasi 5 Specialized Agents

1. **`ProfilerAgent` (Schema & Workload Analyzer)**
   * **Tugas:** Memetakan tabel, relasi FK, tipe kolom, index eksisting, dan mengklasifikasikan workload menjadi `READ` queries vs `WRITE` queries (`INSERT`/`UPDATE`/`DELETE`).
   * **Output (Zod):** `SchemaProfileSchema` (daftar tabel, estimasi kardinalitas, kolom filter/join kritis, pola workload).
2. **`SeederAgent` (Synthetic Chaos Data Generator)**
   * **Tugas:** Menulis script seeding PostgreSQL cepat menggunakan `generate_series()` + distribusi realistis (*skewed hot keys*, 5–15% `NULL`, duplikat terkontrol, rentang timestamp 1 tahun) sebanyak **25.000–50.000 baris** yang dieksekusi < 1,5 detik.
   * **Fallback Deterministik:** Jika script seeding dari agent gagal syntax/constraint di `PGlite`, engine otomatis memberi error PostgreSQL ke `SeederAgent` (maks 2 retry) atau fallback ke generator deterministik berbasis metadata kolom.
3. **`LockAuditorAgent` (Hybrid Static Lock + Risk Analyst)**
   * **Tugas:** Menerima hasil **Deterministic Lock Classifier** (non-LLM) yang mengecek AST/statement migrasi untuk pola berbahaya (`ACCESS EXCLUSIVE`, full table rewrite, `CREATE INDEX` non-concurrent, `ADD CONSTRAINT` tanpa `NOT VALID`, `DROP COLUMN` langsung), lalu memperkaya dengan penjelasan dampak trafik produksi.
4. **`OptimizerAgent` (Patch & Zero-Downtime Author)**
   * **Tugas:** Menghasilkan paket perbaikan lengkap:
     * `expand_migration_sql` (fase aman zero-downtime, mis. `CREATE INDEX CONCURRENTLY`, `ADD CONSTRAINT ... NOT VALID`, tambah kolom nullable).
     * `contract_migration_sql` (fase validasi/cleanup: `VALIDATE CONSTRAINT`, drop kolom lama).
     * `rollback_sql` (skrip pemulihan aman).
     * `optimized_queries[]` (penulisan ulang SQL bila ada anti-pattern seperti *correlated subquery*, `SELECT *`, fungsi membungkus kolom terindeks seperti `DATE(created_at) = ...`).
     * `rationale` (alasan engineering & estimasi tradeoff Read vs Write).
   * **Menerima Feedback Loop:** Pada iterasi > 1, agent menerima `GateFailureDiagnostic` persis dari iterasi sebelumnya dan wajib memperbaiki akar kegagalannya.
5. **`SynthesisAgent` (Proof Narrator & PR Review Writer)**
   * **Tugas:** Mengubah seluruh angka terukur dari 3 Gate menjadi **Executive Summary**, **GitHub PR Review Comment (Markdown)**, dan rekomendasi rollout produksi tanpa mengarang angka baru (seluruh angka di-inject secara deterministik dari hasil eksekusi Postgres!).

---

### Spesifikasi 3 Deterministic Verification Gates (Non-LLM)

#### Gate 1: Zero-Downtime Lock & Rollback Verifier
* **Cara Kerja:**
  1. **Rule/AST Check:** Memindai `expand_migration_sql` dari `OptimizerAgent`. Menolak jika masih ditemukan operasi `ACCESS EXCLUSIVE` destruktif yang tidak aman:
     * `CREATE INDEX` tanpa `CONCURRENTLY` *(Catatan teknis: di dalam `PGlite` single-session untuk benchmark index kita jalankan versi runnable, namun Gate 1 memverifikasi bahwa artifact migrasi produksi WAJIB mencantumkan `CONCURRENTLY` dan tidak dibungkus blok `BEGIN ... COMMIT`!)*.
     * `ALTER TABLE ... ADD CONSTRAINT` tanpa `NOT VALID` (untuk CHECK/FK pada tabel besar).
     * `ALTER TABLE ... ALTER COLUMN ... TYPE` langsung (full table rewrite).
     * `ALTER TABLE ... ADD COLUMN ... NOT NULL` tanpa `DEFAULT` aman atau tanpa fase expand-contract.
  2. **Live Execution & Rollback Test:** Menjalankan `expand_migration_sql` → `contract_migration_sql` → `rollback_sql` di instance `PGlite` terpisah untuk membuktikan **0 SQL syntax error & rollback sukses**.

#### Gate 2: Semantic Result-Set Equivalence Verifier
* **Cara Kerja:**
  1. Pada snapshot DB yang sama (sebelum dan sesudah optimasi query/index), jalankan setiap `READ` query yang dioptimalkan.
  2. Ambil hasil baris (*rows*), lakukan canonical sorting (jika query tidak punya `ORDER BY`, sort deterministik seluruh kolom JSON-serialized), lalu hitung **SHA-256 hash** + `row_count`.
  3. **Kriteria Lulus:** `before.rowCount === after.rowCount && before.sha256 === after.sha256`.
  4. Jika berbeda → **`REJECTED (SEMANTIC_MISMATCH)`** disertai contoh diff baris pertama dan dikirim balik ke `OptimizerAgent`!

#### Gate 3: Scale Benchmark & Read/Write Tradeoff Verifier
* **Cara Kerja:**
  1. Jalankan `ANALYZE;` pada `PGlite` agar statistik PostgreSQL planner akurat terhadap 25k–50k baris.
  2. Jalankan `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` (3x run, ambil median untuk mengurangi noise) pada seluruh `READ` dan `WRITE` queries **sebelum** dan **sesudah** patch diterapkan.
  3. Ekstrak metrik nyata: `executionTimeMs`, `planningTimeMs`, `sharedHitBlocks`, `sharedReadBlocks`, `rootNodeType` (`Seq Scan` vs `Index Scan` / `Bitmap Index Scan`).
  4. **Kriteria Lulus:**
     * Total `READ` latency membaik (minimal speedup ≥ **1.5x** atau *buffer reads* turun ≥ **30%** pada target slow query).
     * Total `WRITE` latency regression masih dalam batas aman (**≤ +25%** atau delta ≤ **+3ms**). Jika agent membuat 5 index boros yang memperlambat `INSERT` secara signifikan → **`REJECTED (WRITE_REGRESSION)`**!

---

## 8. API Contracts & SSE Telemetry Protocol

### Backend REST & Streaming Endpoints

| Method | Endpoint | Deskripsi |
| :--- | :--- | :--- |
| `GET` | `/api/presets` | Mengembalikan 3 skenario preset produksi siap klik. |
| `POST` | `/api/github/pr-diff` | Menerima `{ prUrl }`, mengambil file `.sql` / migrasi dari GitHub public PR via REST API. |
| `POST` | `/api/audits` | Memvalidasi input (Zod), mengecek rate-limit IP (atau header `x-byok-key`), membuat `auditId`, dan memicu pipeline async. Mengembalikan `{ auditId }`. |
| `GET` | `/api/audits/[id]/stream` | **SSE Stream** real-time untuk memantau seluruh aktivitas multi-agent, tool calls, gate verdicts, dan retry loops. |
| `GET` | `/api/audits/[id]` | Mengembalikan full saved report JSON (untuk reload halaman / shareable permalink `/reports/[id]`). |
| `GET` | `/api/health` | Health check server + verifikasi inisialisasi `PGlite`. |

### SSE Event Schema (Tampil Langsung di UI Trace)
```ts
type AuditStreamEvent =
  | { type: "stage_changed"; stage: "profiling" | "seeding" | "baseline" | "lock_audit" | "optimizing" | "verifying" | "synthesizing"; timestamp: number }
  | { type: "agent_thought"; agent: string; message: string; model: string; latencyMs?: number; tokens?: number }
  | { type: "tool_executed"; agent: string; tool: "pglite_exec" | "pglite_explain" | "ast_lock_scan" | "rowset_hash"; durationMs: number; summary: string; ok: boolean }
  | { type: "gate_verdict"; iteration: number; gate: "lock_safety" | "semantic_equivalence" | "workload_benchmark"; passed: boolean; metrics: Record<string, unknown>; reason?: string }
  | { type: "retry_triggered"; iteration: number; failedGates: string[]; feedbackToOptimizer: string }
  | { type: "audit_completed"; auditId: string; reportUrl: string }
  | { type: "audit_error"; message: string; recoverable: boolean };
```

---

## 9. Resilience, Security & Guardrails

1. **Isolasi Sandbox Total:** Setiap audit membuat `new PGlite()` in-memory baru, dengan batas query timeout (`SET statement_timeout = '5000';`), lalu dihancurkan (`await db.close()`) di blok `finally` untuk mencegah *memory leak*.
2. **Input Size & Concurrency Limits:** Batasi ukuran input SQL maksimal 50 KB, maksimal 8 query workload, dan antrean *concurrency* (mis. maks 3 `PGlite` sandbox aktif bersamaan) agar RAM server tetap stabil saat banyak juri mengetes bersamaan.
3. **LLM Fallback Chain (Configurable via `.env`):**
   * Primary (Google Gemini): `gemini-4-hydrogen` / `gemini-3.8-flash` (cepat & hemat untuk profiling, seeding, synthesis) dan `gemini-4-neon` (reasoning & coding mendalam untuk `OptimizerAgent` & `LockAuditorAgent`).
   * Automatic Fallback (OpenAI): Jika HTTP 429 / 503 / timeout → otomatis berpindah ke `gpt-6-luna` (fast) / `gpt-6.1-sol` (coding workhorse) dan mencatat event fallback tersebut di trace UI (poin plus di penjurian!). *(Seluruh model ID dikontrol via env vars agar fleksibel dengan tier API key yang dimiliki.)*
4. **Rate Limiting + BYOK:** Server-key guest mode dibatasi misal **10 audit / IP / jam** dengan pesan jelas + tombol *"Use Your Own Gemini/OpenAI Key"* agar juri tidak pernah terblokir.
5. **Pre-Cached Showcase Reports:** Sediakan juga 1–2 laporan audit tersimpan yang bisa dilihat instan dalam 0 detik jika juri ingin melihat hasil sebelum menjalankan live run baru.

---

## 10. UI/UX, Visual Identity & Lightweight 3D Motion System (Inspired by `superteam.fun`)

Desain visual dan sistem animasi **SchemaPilot** diadaptasi langsung dari audit lengkap seluruh halaman [`superteam.fun`](https://superteam.fun/) (`/`, `/member-perks`, `/branding`, dan `/earn/*`): memadukan **atmosfer kosmik 3D gelap yang dramatis dan penuh animasi** dengan **performa super ringan (60fps, tanpa WebGL berat)**.

### 10.1 Exact Design Tokens (Color Palette & Surfaces)

| Token | Nilai Hex / CSS | Penggunaan di SchemaPilot |
| :--- | :--- | :--- |
| **Void Background** | `#040507` | Background utama seluruh halaman kosmik (`/`, `/scenarios`, `/architecture`, `/playground` dark mode). |
| **Elevated Surface** | `#121212` / `#161616` | Footer watermark, panel modal kanan, container accordion & panel editor. |
| **Primary Accent (Cosmic Purple)** | `#5522DF` *(Tint: `#BCB3FF`)* | Highlight node agent aktif, grafik SVG arsitektur aktif, ambient radial glow, badge AI SDK. |
| **Secondary Accent (Solar Amber)** | `#F4A60B` *(Tint: `#FFD9A1`)* | Hover border gradient 1px, prefix angka seksi (`01`–`06`), highlight *Lock Hazard* & siklus `SELF-CORRECTING`. |
| **Semantic Proof Colors** | Emerald `#10B981` / Crimson `#EF4444` | Status `VERIFIED PASS` (hijau) vs `REJECTED` / `ACCESS EXCLUSIVE` hazard (merah). |
| **Dark Card Gradient** | `linear-gradient(177.68deg, #0e0e0e -18.67%, #000 114.79%)` | Kartu bento 3-kolom, kartu skenario, dan panel KPI. |
| **Hairline Borders** | `#202020`, `#3F3F3F`, `rgba(255,255,255,0.12)` | Menggantikan *drop shadow* berat; memunculkan 1px gradient border saat hover via `:after` opacity fade (`0.3s`): Amber (`linear-gradient(144.34deg, #f5a60b, #d4900a)`) atau Crisp White (`linear-gradient(144.34deg, #f7f3f3, #3f3f3fab)`). |
| **Header & Glass Dropdown** | `#1d1d1f99` + `backdrop-filter: blur(8px)` | Floating navbar & dropdown; purple glass badge memakai `linear-gradient(#161637, #281951)` + `1px solid #b1b1b133`. |
| **Signature Dual-Glow Primary CTA** | `bg: #FFFFFF`, `text: #222327`, `rounded-2xl` | Hover shadow khas Superteam: `box-shadow: 0px -4px 27px rgba(200,108,59,0.68), 0px 4px 12px rgba(57,22,149,1)`. |
| **High-Legibility Light Toggle** *(Opsional di `/playground`)* | `#FFFFFF` / `#F8FAFC` + border `#E2E8F0` + Indigo `#6366F1` | Terinspirasi dari kontras `/earn` pada Superteam bagi pengguna yang ingin membaca diff SQL panjang di mode terang. |

### 10.2 Typography System
* **Display & Headings:** **`Archivo SemiExpanded`** (weights `600`, `700`, `800`; tracking `-0.04em`; line-height `1.1`). Heading seksi (`.section-heading`) memakai gradien metalik (`linear-gradient(173.91deg, #fff0 -102.4%, #fff 116.87%)`) + **animated specular shine sweep** (5s loop CSS `background-clip: text`).
* **Body & UI Copy:** **`Satoshi Variable`** (geometric sans modern, subheading `16px–20px`, tracking `-0.02em` sampai `-0.04em`).
* **Code, SQL, EXPLAIN & SHA-256:** **`JetBrains Mono`** untuk seluruh editor SQL, diff migrasi, trace JSON, dan hash receipt.

### 10.3 Arsitektur 3D & Full Animasi yang Tetap Smooth & Ringan (60 FPS Budget)

Mengikuti rahasia teknis `superteam.fun` (yang mencapai nuansa 3D kosmik kaya **dengan 0 `<canvas>` WebGL berat**), SchemaPilot membangun sensasi **3D penuh & interaktif tanpa membebani GPU/RAM laptop**:

1. **Interactive CSS 3D Isometric Hero Core (Zero WebGL Bloat):**
   * Container hero memakai `perspective: 1000px` dan `transform-style: preserve-3d`.
   * Objek tengah hero adalah **3D Isometric Layered PostgreSQL & Multi-Agent Prism** (tumpukan layer kaca transparan berjarak `translateZ(20px..90px)`: Layer 1 = `Schema & 50k Rows`, Layer 2 = `5-Agent Ring`, Layer 3 = `3 Deterministic Proof Gates`, Layer 4 = `Verified Shield`) yang merespons posisi kursor dengan *spring tilt* (`rotateX/rotateY` via `motion` `14.14`) dan *ambient floating* lembut.
2. **Pure-CSS 3-Layer Parallax Starfield:**
   * 3 lapisan bintang (`1px` durasi `100s`, `2px` durasi `125s`, `3px` durasi `175s`) menggunakan satu properti GPU-composited (`transform: translateY(-2560px)`), tanpa JavaScript tick per frame.
3. **GSAP `3.15.1` (`@gsap/react`) Choreographed Reveals:**
   * Entrance navbar & **split-line Hero H1 reveal** (`translate3d` + `opacity` stagger), *scroll-triggered* stagger untuk kartu bento, serta animasi *count-up* metrik (`186.4ms → 2.3ms`, `81x Faster`).
4. **Layered Ambient Lighting + SVG Grain Texture:**
   * Radial glow SVG/CSS berlapis (`#5522DF` purple + `#F4A60B` amber) di belakang bento grid + filter SVG `<feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves="4">` (`mix-blend-mode: overlay`) untuk tekstur matte premium.
5. **Pure-CSS Infinite Dual-Row Marquee & Modal Micro-Interactions:**
   * Dual-row marquee 80 detik (`translateX(0%) → translateX(-100%)`) yang otomatis **pause-on-hover** untuk menampilkan kartu bukti benchmark terverifikasi & ekosistem ORM.
   * Split 2-pane modal dengan `scale(0.85) → scale(1)` spring entrance (`0.3s`) dan mobile bottom-sheet `slideUp`.
6. **Hard Performance Guardrails:**
   * Hanya menganimasikan properti GPU-composited (`transform`, `opacity`, `background-position`) — **dilarang** menganimasikan `width/height/top/left/box-shadow` di loop kontinyu.
   * `IntersectionObserver` menghentikan animasi latar saat seksi keluar viewport.
   * Mematuhi `@media (prefers-reduced-motion: reduce)` secara otomatis.

### 10.4 Multi-Page Sitemap (5 Halaman Terpadu ala `superteam.fun`)

| Route | Referensi Gaya dari `superteam.fun` | Fungsi & Elemen Utama di SchemaPilot |
| :--- | :--- | :--- |
| **`/`** *(Cosmic 3D Landing)* | `superteam.fun/` | 1. Glass Navbar + Dual-Glow CTA **`Launch Sandbox`**.<br>2. **Cosmic 3D Hero** (3-layer starfield + 3D Isometric Postgres/Agent Prism + GSAP split-text H1).<br>3. **Interactive Lock Hazard Matrix** (grid chip `#202020` dengan hover border amber 1px) + **Textured SVG Multi-Agent Flow Map** ber-highlight `#5522DF`.<br>4. **3-Column Staggered Proof Gate Bento** (Gate 1 Lock, Gate 2 SHA-256 tengah agak turun, Gate 3 50k Benchmark) — klik kartu membuka **Split 2-Pane Modal**.<br>5. **Dual-Row Infinite Marquee** (kartu bukti benchmark & ORM: PostgreSQL, Prisma, Drizzle, TypeORM, Alembic).<br>6. **Rounded-64px CTA Band** → `/playground` + **Watermarked `#121212` Footer** (`SP`). |
| **`/playground`** *(Autonomous Audit Console)* | Core SaaS App + Dark/Light toggle ala `/earn` | **Workspace Split-Pane Interaktif:**<br>• **Kiri (40%):** Editor SQL 3-tab (`Schema DDL`, `Proposed Migration`, `Workload Queries`), 3 tombol Preset 1-Klik, Import GitHub PR URL, BYOK modal, CTA Dual-Glow **"Run Autonomous Audit & Proof"**.<br>• **Kanan Atas:** **Live 3D-Tilted Agent Pipeline DAG** (Node 1→5 + 3 Gate Badges real-time: biru running, merah `REJECTED`, amber `SELF-CORRECTING`, hijau `VERIFIED PASS`) + Telemetry Strip (`50,000 rows`, latency, tokens, model aktif) + Raw Tool Trace.<br>• **Kanan Bawah (4 Proof Tabs):** *Performance Proof* (KPI + EXPLAIN Tree Diff + Recharts Read vs Write), *Zero-Downtime Migration* (Lock table + Side-by-Side Expand-Contract & Rollback Diff), *Equivalence Receipt* (SHA-256 exact match), dan *PR Review Export* (Copy Markdown + Share Link). |
| **`/scenarios`** *(Disaster Templates Gallery)* | `superteam.fun/member-perks` | Shell kosmik `#040507`, metallic heading **"Production Disasters"**, grid 3-kolom kartu `.scenario-card` (`#3f3f3f → #f6f3f3` hover border + dark gradient) berisi 3 preset utama + template bonus (*Missing Partial Index*, *JSONB GIN Bottleneck*, *Unsafe Enum Alter*) dengan tombol 1-klik **"Load & Prove"**. |
| **`/architecture`** *(Engineering Deep-Dive)* | `superteam.fun/branding` | Shell kosmik `#040507` dengan **6 seksi bernomor ber-prefix Amber `#F4A60B`** (`01 Multi-Agent State Machine` s/d `06 Resilience, Sandbox Isolation & Fallback`) + widget status live `/api/health` (`PGlite` & LLM Provider status) — dirancang khusus untuk mendongkrak penilaian juri pada **35% Technical Architecture**. |
| **`/reports/[id]`** *(Shareable Proof Permalink)* | Clean Proof View | Halaman permanen hasil audit terverifikasi (metrik `EXPLAIN`, SHA-256 digest, Expand-Contract SQL, dan histori iterasi retry) yang bisa langsung dibagikan ke PR atau dibuka juri. |

---

## 11. Rencana Eksekusi 59 Jam (5 Des 01:20 WIB → 7 Des 12:00 WIB)

Target keras: **Deploy selesai & video demo siap 4 jam sebelum deadline (7 Des 08:00 WIB)** agar bebas drama menit terakhir.

| Fase | Waktu (WIB) | Target Deliverable Konkret |
| :--- | :--- | :--- |
| **Fase 1: Foundation & Sandbox Engine** | **5 Des, 01:45 – 12:00** *(~10 jam termasuk istirahat)* | Setup Next.js `16.5` + React `19.3` + Tailwind `4.3` + `shadcn/ui` + font (`Archivo SemiExpanded`, `Satoshi`, `JetBrains Mono`). Uji server-side `@electric-sql/pglite` `0.6.1` menjalankan schema + seeding 50k baris (<1.5s) + ekstraksi `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` + SHA-256 rowset hash. Bangun **Deterministic Lock Classifier** (Gate 1), **Equivalence Verifier** (Gate 2), dan **Benchmark Verifier** (Gate 3) + unit test 3 preset. |
| **Fase 2: Multi-Agent Orchestrator & SSE** | **5 Des, 13:00 – 23:00** *(~10 jam)* | Implementasi 5 Agents dengan Zod `4.6` structured outputs via Vercel AI SDK `7.1` (`generateText` + `Output.object`) + Primary/Fallback model. Sambungkan **Closed-Loop Retry (Gate Reject → Optimizer Revise)**. Bangun endpoint `/api/audits`, `/api/audits/[id]/stream` (SSE), `/api/github/pr-diff`, dan SQLite report persistence. Verifikasi ke-3 preset lolos end-to-end dengan minimal 1 skenario memicu real self-correction. |
| **Fase 3: Superteam-Style 3D Cosmic UI & Console** | **6 Des, 08:00 – 19:00** *(~11 jam)* | Bangun design system kosmik (`#040507`, starfield CSS, GSAP `3.15` split-text, `motion` `14.14` 3D isometric prism & tilt cards, metallic sheen, marquee, watermarked footer). Implementasi 5 halaman: `/` (3D Cosmic Landing), `/playground` (SQL Editor + Live SSE Agent DAG + 4 Proof Tabs), `/scenarios`, `/architecture`, dan `/reports/[id]`. |
| **Fase 4: Deploy, Hardening & 60fps Stress Test** | **6 Des, 20:00 – 7 Des, 01:00** *(~5 jam)* | Deploy ke **Railway / Render**. Stress test 5 audit paralel (cek RAM `PGlite` cleanup, rate-limiter, BYOK fallback, error handling SQL invalid) + audit performa animasi 60fps & responsivitas mobile. **FEATURE FREEZE jam 01:00 WIB.** |
| **Fase 5: Demo Video, README & Devpost** | **7 Des, 06:00 – 10:30** *(~4.5 jam)* | Rekam video *technical walkthrough* 2 menit 45 detik (1080p, audio jernih — tunjukkan landing 3D smooth → live audit di `/playground` → self-correction → `/architecture`). Rapikan README GitHub + diagram arsitektur. Lengkapi halaman submission Devpost & tes ulang Live URL dari mode Incognito. **Submit maksimal 10:30 WIB (buffer 90 menit sebelum deadline 12:00 WIB).** |

---

## 12. Blueprint Video Demo (2 Menit 45 Detik) & Devpost Checklist

### Storyboard Video Walkthrough (Target 15% Execution & Clarity)
* **0:00 – 0:25 (Hook & Problem):** Tunjukkan kenapa migrasi DB & query LLM biasa berbahaya (*production locks*, *slow queries at scale*, dan LLM *semantic hallucination*). Perkenalkan **SchemaPilot**: *"Not a SQL chat wrapper — an autonomous Postgres guard that proves its fixes."*
* **0:25 – 1:45 (Live End-to-End Demo — Tanpa Cut Palsu):**
  1. Buka Live URL (mode publik tanpa login) → klik preset **"E-Commerce Flash Sale Lock Disaster"** (atau tempel link GitHub PR).
  2. Sorot **Live Agent DAG** saat `SeederAgent` mengisi 50.000 baris nyata di `PGlite` dan `LockAuditor` menandai `ACCESS EXCLUSIVE` lock.
  3. **Momen Klimaks:** Tunjukkan saat Gate menolak proposal pertama (misal *lock hazard* atau *write regression*) → `OptimizerAgent` melakukan *self-correction* → ketiga Gate berubah hijau (**VERIFIED PASS**).
  4. Tampilkan 3 tab bukti: **EXPLAIN Diff (`180ms → 2ms`, buffer -97%)**, **Expand-Contract + Rollback SQL**, dan **SHA-256 Equivalence Proof**, lalu klik **Copy GitHub PR Review**.
* **1:45 – 2:30 (Architecture Deep Dive):** Tampilkan diagram arsitektur di README/slide singkat — jelaskan 5 specialized agents, 3 deterministic non-LLM gates, isolasi `PGlite` per sesi, Zod schema validation, dan model fallback.
* **2:30 – 2:45 (Closing):** Tunjukkan Live URL publik & GitHub repo yang rapi siap dites juri.

### Pre-Submission Checklist
- [ ] Live URL bisa diakses publik dari browser Incognito tanpa login.
- [ ] Ketiga preset 1-klik berjalan mulus end-to-end dengan speedup nyata & 0 error.
- [ ] Input custom SQL & GitHub PR URL sudah diuji (termasuk input SQL invalid untuk menguji graceful error handling).
- [ ] Repository GitHub publik, bebas API key (`.env.example` tersedia), struktur folder bersih, README memiliki diagram arsitektur & cara run lokal.
- [ ] Video demo di-upload (YouTube/Loom publik) dan dilampirkan di Devpost sebelum **7 Desember 2026, 12:00 WIB**.
