import Link from "next/link";
import { ShieldCheck, Cpu, Database, ExternalLink } from "lucide-react";
import { SchemaPilotMark } from "./SchemaPilotMark";

const CHIP_CLASS =
  "inline-flex items-center gap-1.5 rounded-full border border-line bg-fg/[0.04] px-3 py-1 text-xs font-medium text-fg-muted";

const LINK_CLASS = "rounded transition-colors hover:text-fg";

export function Footer() {
  return (
    <footer className="relative mt-24 overflow-hidden rounded-t-[36px] border-t border-line bg-surface sm:rounded-t-[48px]">
      {/* Oversized Subtle Watermark Graphic */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute -bottom-16 right-4 select-none font-display text-[220px] font-extrabold leading-none tracking-tighter text-fg/[0.035] sm:right-12 sm:text-[310px]"
      >
        sp
      </div>

      <div className="relative z-10 mx-auto max-w-7xl px-6 py-14 sm:px-8 lg:py-16">
        <div className="grid gap-10 md:grid-cols-12">
          {/* Brand Column */}
          <div className="md:col-span-5">
            <Link href="/" className="inline-flex items-center gap-3 rounded-lg">
              <SchemaPilotMark className="h-9 w-9" />
              <span className="font-display text-2xl font-bold text-fg">schemapilot</span>
            </Link>
            <p className="mt-4 max-w-md text-sm leading-relaxed text-fg-muted">
              The Autonomous PostgreSQL Migration &amp; Workload Guard that proves every fix
              inside an isolated ephemeral <span className="font-semibold text-violet">PGlite</span>{" "}
              sandbox across 50,000 skewed rows — before your PR touches production.
            </p>
            <div className="mt-5 flex flex-wrap gap-2">
              <span className={CHIP_CLASS}>
                <Database className="h-3.5 w-3.5 text-violet" aria-hidden="true" />
                PostgreSQL 16/17 WASM
              </span>
              <span className={CHIP_CLASS}>
                <ShieldCheck className="h-3.5 w-3.5 text-ok" aria-hidden="true" />
                3 Deterministic Gates
              </span>
              <span className={CHIP_CLASS}>
                <Cpu className="h-3.5 w-3.5 text-amber" aria-hidden="true" />
                5-Agent Closed Loop
              </span>
            </div>
          </div>

          {/* Navigation Columns */}
          <div className="grid grid-cols-2 gap-8 sm:grid-cols-3 md:col-span-7">
            <nav aria-labelledby="footer-product">
              <h2
                id="footer-product"
                className="font-display text-xs font-bold uppercase tracking-[0.14em] text-amber"
              >
                Product
              </h2>
              <ul className="mt-4 space-y-2.5 text-sm font-semibold text-fg-muted">
                <li>
                  <Link href="/playground" className={LINK_CLASS}>
                    Audit Playground
                  </Link>
                </li>
                <li>
                  <Link href="/scenarios" className={LINK_CLASS}>
                    Disaster Scenarios
                  </Link>
                </li>
                <li>
                  <Link href="/reports/rpt-flash-sale-01" className={LINK_CLASS}>
                    Verified Proof Report
                  </Link>
                </li>
              </ul>
            </nav>

            <nav aria-labelledby="footer-engineering">
              <h2
                id="footer-engineering"
                className="font-display text-xs font-bold uppercase tracking-[0.14em] text-violet"
              >
                Engineering
              </h2>
              <ul className="mt-4 space-y-2.5 text-sm font-semibold text-fg-muted">
                <li>
                  <Link href="/architecture" className={LINK_CLASS}>
                    System Architecture
                  </Link>
                </li>
                <li>
                  <Link href="/architecture#gates" className={LINK_CLASS}>
                    Deterministic Gates
                  </Link>
                </li>
                <li>
                  <Link href="/architecture#resilience" className={LINK_CLASS}>
                    Fallback &amp; Guardrails
                  </Link>
                </li>
              </ul>
            </nav>

            <div>
              <h2 className="font-display text-xs font-bold uppercase tracking-[0.14em] text-fg-subtle">
                Competition
              </h2>
              <ul className="mt-4 space-y-2.5 text-sm font-semibold text-fg-muted">
                <li>
                  <a
                    href="https://zyrelyx-global-ai-hackathon.devpost.com/"
                    target="_blank"
                    rel="noreferrer"
                    className={`inline-flex items-center gap-1.5 ${LINK_CLASS}`}
                  >
                    Zyrelyx AI Hackathon
                    <ExternalLink className="h-3.5 w-3.5 opacity-70" aria-hidden="true" />
                    <span className="sr-only">(opens in a new tab)</span>
                  </a>
                </li>
                <li className="text-xs font-normal leading-relaxed text-fg-subtle">
                  Built with Next.js 16.5 · React 19.3 · Tailwind 4.3 · GSAP 3.15
                </li>
              </ul>
            </div>
          </div>
        </div>

        <div className="mt-12 flex flex-col items-start justify-between gap-3 border-t border-line pt-6 text-xs text-fg-subtle sm:flex-row sm:items-center">
          <p>© 2026 SchemaPilot. Autonomous PostgreSQL Migration &amp; Workload Guard.</p>
          <p className="font-mono-code text-[11px]">
            ZERO-WRAPPER · CLOSED-LOOP EXECUTION · 60FPS COSMIC UI
          </p>
        </div>
      </div>
    </footer>
  );
}
