import { ImageResponse } from "next/og";
import { BRAND } from "@/lib/brand";

export const alt = `${BRAND.name}: ${BRAND.tagline}`;
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

const ROWS = [
  ["medical_records", "Anyone", "Owner only"],
  ["payments", "Anyone", "Owner only"],
  ["profiles.role", "Any user", "Server only"],
];

export default function OpenGraphImage() {
  return new ImageResponse(
    (
      <div style={{ width: "100%", height: "100%", display: "flex", flexDirection: "column", justifyContent: "space-between", padding: "60px 68px", backgroundColor: "#0e0e0d", color: "#ecebe6", fontFamily: "sans-serif" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
          <svg width="36" height="36" viewBox="6 5.75 24 24" fill="#ecebe6">
            <path d="M18 8.5L26 13.1L18 17.7L10 13.1L18 8.5Z" />
            <path d="M10 18.6L18 23.2L26 18.6V22.4L18 27L10 22.4V18.6Z" fillOpacity="0.45" />
          </svg>
          <span style={{ fontSize: 30, fontWeight: 600, letterSpacing: "-0.02em" }}>{BRAND.name}</span>
        </div>

        <div style={{ display: "flex", flexDirection: "column", fontSize: 72, fontWeight: 600, lineHeight: 1.06, letterSpacing: "-0.035em" }}>
          <span>Can a stranger read</span>
          <span>your customers&apos; data?</span>
        </div>

        <div style={{ display: "flex", flexDirection: "column", borderTop: "1px solid rgba(236,235,230,0.16)" }}>
          {ROWS.map(([table, before, after]) => (
            <div key={table} style={{ display: "flex", alignItems: "center", padding: "13px 0", borderBottom: "1px solid rgba(236,235,230,0.09)", fontSize: 25 }}>
              <span style={{ width: 460, color: "#a5a49c" }}>{table}</span>
              <span style={{ width: 300, color: "#ee9a95" }}>{before}</span>
              <span style={{ color: "#74c497" }}>{after}</span>
            </div>
          ))}
        </div>
      </div>
    ),
    size
  );
}
