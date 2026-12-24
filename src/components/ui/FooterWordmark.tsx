"use client";

import { usePathname } from "next/navigation";
import { BRAND } from "@/lib/brand";

/**
 * Oversized embossed display wordmark shown at the bottom of the landing-page footer only.
 * Rendered as pure inline SVG with CSS theme tokens so it stays razor-sharp at any width
 * and adapts automatically to both Ink (dark) and Paper (light) themes.
 */
export function FooterWordmark() {
  const pathname = usePathname();
  if (pathname !== "/") return null;

  return (
    <div
      aria-hidden="true"
      className="footer-wordmark pointer-events-none mx-auto -mt-4 max-w-7xl select-none px-4 pb-2 sm:-mt-6 sm:px-6 sm:pb-4 lg:px-8"
    >
      <svg
        viewBox="0 0 1200 246"
        role="presentation"
        className="block h-auto w-full overflow-visible"
      >
        <defs>
          <linearGradient id="sp-footer-wordmark-fill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" style={{ stopColor: "var(--fg)" }} stopOpacity={0.065} />
            <stop offset="68%" style={{ stopColor: "var(--fg)" }} stopOpacity={0.025} />
            <stop offset="100%" style={{ stopColor: "var(--fg)" }} stopOpacity={0.004} />
          </linearGradient>
          <linearGradient id="sp-footer-wordmark-stroke" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" style={{ stopColor: "var(--fg)" }} stopOpacity={0.2} />
            <stop offset="60%" style={{ stopColor: "var(--fg)" }} stopOpacity={0.075} />
            <stop offset="100%" style={{ stopColor: "var(--fg)" }} stopOpacity={0.01} />
          </linearGradient>
        </defs>
        <text
          x="600"
          y="198"
          textAnchor="middle"
          fill="url(#sp-footer-wordmark-fill)"
          stroke="url(#sp-footer-wordmark-stroke)"
          strokeWidth="2.2"
          strokeLinejoin="round"
          strokeLinecap="round"
          paintOrder="stroke fill"
          style={{
            fontFamily: "var(--font-sans), ui-sans-serif, system-ui, sans-serif",
            fontSize: "242px",
            fontWeight: 800,
            fontStyle: "italic",
            letterSpacing: "-0.045em",
          }}
        >
          {BRAND.name}
        </text>
      </svg>
    </div>
  );
}
