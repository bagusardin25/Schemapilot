import { ImageResponse } from "next/og";

export const alt = "SchemaPilot — Autonomous PostgreSQL Migration & Workload Guard";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

const GATES = [
  { num: "GATE 01", title: "Lock & Rollback", detail: "Zero blocking locks · live rollback replay" },
  { num: "GATE 02", title: "SHA-256 Equivalence", detail: "Canonical rowset digests before vs after" },
  { num: "GATE 03", title: "EXPLAIN Tradeoff", detail: "Read speedup verified against write budget" },
];

export default function OpenGraphImage() {
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          padding: "56px 64px",
          backgroundColor: "#0e0e0d",
          color: "#ecebe6",
          fontFamily: "sans-serif",
          backgroundImage:
            "linear-gradient(to right, rgba(236,235,230,0.05) 1px, transparent 1px), linear-gradient(to bottom, rgba(236,235,230,0.05) 1px, transparent 1px)",
          backgroundSize: "48px 48px",
        }}
      >
        {/* Top brand bar */}
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 16 }}>
            <svg width="36" height="36" viewBox="0 0 28 28" fill="none">
              <path d="M14 4 L24 9.5 L14 15 L4 9.5 Z" fill="#ecebe6" />
              <path d="M4 14.5 L14 20 L24 14.5" stroke="#8fb2dc" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
              <path d="M4 19.5 L14 25 L24 19.5" stroke="#74c497" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            <span style={{ fontSize: 30, fontWeight: 700, letterSpacing: "-0.03em", color: "#ecebe6" }}>
              SchemaPilot
            </span>
          </div>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 10,
              padding: "8px 16px",
              borderRadius: 999,
              border: "1px solid rgba(116,196,151,0.35)",
              backgroundColor: "rgba(116,196,151,0.10)",
              color: "#74c497",
              fontSize: 16,
              fontWeight: 600,
            }}
          >
            <span>PGlite PostgreSQL 19 WASM · 3 Non-LLM Gates</span>
          </div>
        </div>

        {/* Center editorial thesis */}
        <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
          <div style={{ fontSize: 68, fontWeight: 700, lineHeight: 1.04, letterSpacing: "-0.035em", display: "flex", flexDirection: "column" }}>
            <span>Prove every Postgres</span>
            <span style={{ color: "#8fb2dc" }}>migration before deploy.</span>
          </div>
          <div style={{ fontSize: 23, color: "#a5a49c", lineHeight: 1.4, maxWidth: 960 }}>
            Five specialized agents rewrite blocking DDL and slow queries inside an ephemeral Postgres sandbox — and no patch ships until three deterministic gates verify it.
          </div>
        </div>

        {/* Bottom 3 gate cards */}
        <div style={{ display: "flex", gap: 18 }}>
          {GATES.map((g) => (
            <div
              key={g.num}
              style={{
                flex: 1,
                display: "flex",
                flexDirection: "column",
                gap: 8,
                padding: "18px 22px",
                borderRadius: 12,
                backgroundColor: "#151514",
                border: "1px solid rgba(236,235,230,0.14)",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                <span style={{ fontSize: 13, fontWeight: 700, letterSpacing: "0.08em", color: "#8fb2dc" }}>
                  {g.num}
                </span>
                <span style={{ fontSize: 13, fontWeight: 700, color: "#74c497" }}>VERIFIED</span>
              </div>
              <span style={{ fontSize: 21, fontWeight: 700, color: "#ecebe6", letterSpacing: "-0.01em" }}>
                {g.title}
              </span>
              <span style={{ fontSize: 15, color: "#a5a49c" }}>{g.detail}</span>
            </div>
          ))}
        </div>
      </div>
    ),
    size
  );
}
