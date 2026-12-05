import React from "react";
import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { AuditReplay } from "./AuditReplay";

// SQL sources the engine accepts as-is: anything that ends up as plain PostgreSQL.
const SOURCES = [
  "PostgreSQL 16 / 17",
  "Prisma Migrate",
  "Drizzle Kit",
  "TypeORM",
  "Knex",
  "Alembic",
  "GitHub pull requests",
];

const stagger = (index: number) => ({ "--i": index }) as React.CSSProperties;

export function HeroSection() {
  return (
    <section className="relative overflow-hidden border-b border-line">
      <div aria-hidden="true" className="blueprint-grid-top" />
      <div aria-hidden="true" className="hero-wash" />

      <div className="relative mx-auto max-w-7xl px-4 pt-14 sm:px-6 sm:pt-20 lg:px-8 lg:pt-24">
        {/* Statement */}
        <div className="mx-auto max-w-3xl text-center">
          <Link
            href="/playground?import=1"
            style={stagger(0)}
            className="rise-in group inline-flex max-w-full items-center gap-2.5 rounded-full border border-line-strong bg-surface py-1 pl-1 pr-3 text-[13px] text-fg-muted shadow-raised transition-colors hover:text-fg"
          >
            <span className="rounded-full bg-fg px-2 py-0.5 text-[11px] font-semibold leading-4 text-canvas">
              New
            </span>
            <span className="truncate">Audit a migration straight from a GitHub pull request</span>
            <ArrowRight
              className="h-3.5 w-3.5 shrink-0 text-fg-subtle transition-transform duration-200 group-hover:translate-x-0.5"
              aria-hidden="true"
            />
          </Link>

          <h1
            style={stagger(1)}
            className="rise-in display-serif mt-7 text-[clamp(2.6rem,6.4vw,5rem)] leading-[1.02] tracking-[-0.03em]"
          >
            Prove every Postgres migration <em className="italic">before deploy.</em>
          </h1>

          <p
            style={stagger(2)}
            className="rise-in mx-auto mt-6 max-w-2xl text-[17px] leading-[1.65] text-fg-muted sm:text-lg sm:leading-[1.6]"
          >
            SchemaPilot replays each migration in an ephemeral Postgres sandbox on tens of
            thousands of seeded rows, rewrites what would lock production, and proves the fix
            with three deterministic gates.
          </p>

          <div
            style={stagger(3)}
            className="rise-in mt-9 flex flex-col items-stretch justify-center gap-3 sm:flex-row sm:items-center"
          >
            <Link
              href="/playground"
              className="primary-cta inline-flex h-12 items-center justify-center px-6 text-[15px]"
            >
              Launch live sandbox
            </Link>
            <Link
              href="/playground?preset=flash-sale-lock&autorun=1"
              className="btn-secondary group h-12 px-6 text-[15px]"
            >
              Run the flash-sale disaster
              <ArrowRight
                className="h-4 w-4 text-fg-subtle transition-transform duration-200 group-hover:translate-x-0.5"
                aria-hidden="true"
              />
            </Link>
          </div>

          <p style={stagger(4)} className="rise-in mt-5 text-[13px] text-fg-subtle">
            No login required. Runs in a guest sandbox.
          </p>
        </div>

        {/* Product preview: a recorded audit, replayed */}
        <div style={stagger(5)} className="rise-in mx-auto mt-14 max-w-6xl sm:mt-16">
          <AuditReplay />
        </div>

        {/* Accepted SQL sources */}
        <div className="mx-auto max-w-6xl py-12 sm:py-14">
          <p className="text-center text-[13px] text-fg-subtle">
            Reads the SQL your stack already produces
          </p>
          <ul className="mt-5 flex flex-wrap items-center justify-center gap-x-8 gap-y-3 text-[15px] font-medium text-fg-muted">
            {SOURCES.map((source) => (
              <li key={source}>{source}</li>
            ))}
          </ul>
        </div>
      </div>
    </section>
  );
}
