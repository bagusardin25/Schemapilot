/**
 * Fixed page backdrop.
 * Night: 3-layer CSS starfield + nebula glows + matte grain.
 * Daylight: star-chart dot grid + the same glows as soft washes.
 */
export function CosmicShell() {
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 -z-10 overflow-hidden bg-canvas"
    >
      {/* 3-Layer Pure-CSS GPU Starfield (night only) */}
      <div className="starfield-layer stars-sm opacity-75 light:hidden" />
      <div className="starfield-layer stars-md opacity-70 light:hidden" />
      <div className="starfield-layer stars-lg opacity-65 light:hidden" />

      {/* Star-chart dot grid (daylight only) */}
      <div className="daylight-grid hidden light:block" />

      {/* Layered Ambient Radial Glows (Cosmic Purple + Solar Amber) */}
      <div
        className="absolute -top-48 left-1/2 h-[640px] w-[1100px] -translate-x-1/2 rounded-full blur-[120px]"
        style={{
          opacity: "var(--glow-1)",
          background:
            "radial-gradient(ellipse at center, #5522DF 0%, rgba(85, 34, 223, 0.25) 45%, transparent 72%)",
        }}
      />
      <div
        className="absolute top-[18%] -right-40 h-[480px] w-[520px] rounded-full blur-[130px]"
        style={{
          opacity: "var(--glow-2)",
          background:
            "radial-gradient(circle, #F4A60B 0%, rgba(244, 166, 11, 0.12) 55%, transparent 75%)",
        }}
      />
      <div
        className="absolute bottom-[-12%] -left-32 h-[500px] w-[560px] rounded-full blur-[130px]"
        style={{
          opacity: "var(--glow-3)",
          background:
            "radial-gradient(circle, #5522DF 0%, rgba(85, 34, 223, 0.14) 55%, transparent 75%)",
        }}
      />

      {/* Subtle SVG FractalNoise Matte Grain Overlay */}
      <svg
        className="absolute inset-0 h-full w-full mix-blend-overlay"
        style={{ opacity: "var(--grain)" }}
      >
        <filter id="cosmic-grain">
          <feTurbulence
            type="fractalNoise"
            baseFrequency="0.85"
            numOctaves="3"
            stitchTiles="stitch"
          />
        </filter>
        <rect width="100%" height="100%" filter="url(#cosmic-grain)" />
      </svg>
    </div>
  );
}
