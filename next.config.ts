import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  images: {
    unoptimized: true,
  },
  // Loaded with native Node `require` instead of being bundled: libpg-query and PGlite locate
  // their .wasm/.data files relative to their own package folder at runtime.
  serverExternalPackages: ["libpg-query", "@electric-sql/pglite"],
  // The PGlite worker is started by file path (src/server/sandbox/pglite-worker.mjs), so the
  // file tracer cannot see it; keep it and PGlite's runtime files in traced deployments. The
  // package.json is needed too: the worker's `import "@electric-sql/pglite"` resolves through
  // its "exports" map (including "./contrib/*").
  outputFileTracingIncludes: {
    "/api/**/*": [
      "./src/server/sandbox/pglite-worker.mjs",
      "./node_modules/@electric-sql/pglite/package.json",
      "./node_modules/@electric-sql/pglite/dist/**/*",
    ],
  },
  // Addresses of the pages before the access check replaced the migration audit.
  async redirects() {
    return [
      { source: "/playground", destination: "/check", permanent: false },
      { source: "/scenarios", destination: "/examples", permanent: false },
    ];
  },
  // Baseline hardening for every response. The host already sends HSTS; a Content-Security-Policy
  // is left out on purpose until it can be nonce-based, so it cannot break hydration.
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "SAMEORIGIN" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), browsing-topics=()" },
        ],
      },
    ];
  },
};

export default nextConfig;
