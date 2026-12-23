import React from "react";
import Link from "next/link";
import { ArrowRight, Plus } from "lucide-react";
import { PRESET_SCENARIOS } from "@/lib/presets";
import { formatNum } from "@/lib/utils";
import { config } from "@/server/config";
import { CrosshairRow, ScrollReveal } from "./ScrollPrimitives";

// Limits come from the server configuration this deployment was built with.
const REPORT = PRESET_SCENARIOS[0].report;
/** True while every recorded run on the landing page came from the deterministic engine. */
const RECORDED_DETERMINISTIC = PRESET_SCENARIOS.every((p) => p.report.mode === "deterministic");

const QUESTIONS: { q: string; a: React.ReactNode }[] = [
  {
    q: "Does an LLM decide whether my migration is safe?",
    a: (
      <>
        No. Agents may draft the rewrite, but the verdict comes from three deterministic gates
        that execute real SQL in the sandbox: a lock scan with a live expand, contract and
        rollback replay, SHA-256 hashes of every result set, and measured EXPLAIN plans. With
        no API key configured the whole loop runs on the deterministic engine
        {RECORDED_DETERMINISTIC ? ", which is how the recorded runs on this page were produced" : ""}.
      </>
    ),
  },
  {
    q: "Where does my SQL run?",
    a: (
      <>
        On the server, inside an in-memory PGlite sandbox (PostgreSQL compiled to WebAssembly)
        that is created for the audit and discarded when it ends. Nothing connects to your
        database. The finished report, including the SQL you submitted, is kept by the server
        (in SQLite on a long-lived host, in memory only on a serverless one) and in the
        browser that ran the audit.
      </>
    ),
  },
  {
    q: "How close is the sandbox to production?",
    a: (
      <>
        The parser, planner and executor are PostgreSQL&apos;s own, so plans, constraint
        validation and DDL behave as they do on a server. The data is synthetic: generated from
        your schema with skewed distributions, {formatNum(config.sandbox.defaultRows)} rows in
        the largest table by default. Latencies are comparisons inside one sandbox, before
        against after, and not a forecast of production timings. Lock hazards come from more
        than 20 deterministic rules over the parsed statements.
      </>
    ),
  },
  {
    q: "What are the limits of the guest sandbox?",
    a: (
      <>
        {config.rateLimitPerHour} audits per hour per IP address, {config.maxInputBytes / 1000} KB
        per SQL input, {config.maxWorkloadQueries} workload queries and up to{" "}
        {REPORT.maxIterations} optimizer iterations per audit. With your own Gemini, OpenAI,
        Anthropic or DeepSeek key the ceiling rises to {config.byokRateLimitPerHour} audits per hour; the key is sent
        with each request and never stored.
      </>
    ),
  },
  {
    q: "What do I get when an audit finishes?",
    a: (
      <>
        A proof report: the zero-downtime patch split into expand, contract and rollback
        scripts, the EXPLAIN trees before and after, a SHA-256 receipt for every workload
        query, the measured write cost and a review ready to paste into the pull request. On
        a long-lived host its link can be shared; on serverless hosts it opens only in the
        browser that ran the audit.
      </>
    ),
  },
  {
    q: "Which migration tools does it work with?",
    a: (
      <>
        Anything that ends up as plain PostgreSQL: Prisma Migrate, Drizzle Kit, TypeORM, Knex
        or Alembic output, or hand-written SQL. Given a public GitHub pull request URL, the
        importer collects the migration files, the schema as it was before the change and any
        workload queries it finds.
      </>
    ),
  },
];

export function FaqSection() {
  return (
    <section id="faq" className="relative scroll-mt-16 border-t border-line py-24 sm:py-28">
      <CrosshairRow position="top" />
      <div className="mx-auto grid max-w-7xl grid-cols-1 gap-12 px-4 sm:px-6 lg:grid-cols-12 lg:px-8">
        <ScrollReveal className="min-w-0 lg:col-span-4">
          <p className="eyebrow text-fg-subtle">Questions</p>
          <h2 className="display-serif mt-5 text-[clamp(2.1rem,3.6vw,3rem)]">
            What engineers ask first.
          </h2>
          <p className="mt-5 text-base leading-relaxed text-fg-muted">
            The short answers. The architecture page covers the sandbox, the gates and the
            failover path in detail.
          </p>
          <Link
            href="/architecture"
            className="group mt-6 inline-flex min-h-9 items-center gap-1.5 rounded text-sm font-medium text-fg"
          >
            <span className="link-quiet">Read the architecture</span>
            <ArrowRight
              className="h-3.5 w-3.5 text-fg-subtle transition-transform duration-200 group-hover:translate-x-0.5"
              aria-hidden="true"
            />
          </Link>
        </ScrollReveal>

        <div className="min-w-0 border-t border-line lg:col-span-8">
          {QUESTIONS.map((item, i) => (
            <ScrollReveal key={item.q} delay={i * 0.045} y={10}>
              <details className="faq-item group border-b border-line">
                <summary className="flex items-start justify-between gap-6 rounded py-5 text-left">
                  <h3 className="text-[17px] font-medium leading-snug tracking-[-0.01em] text-fg">
                    {item.q}
                  </h3>
                  <Plus
                    className="faq-icon mt-1 h-4 w-4 shrink-0 text-fg-subtle"
                    strokeWidth={1.75}
                    aria-hidden="true"
                  />
                </summary>
                <p className="max-w-2xl pb-6 pr-10 text-[15px] leading-[1.7] text-fg-muted">
                  {item.a}
                </p>
              </details>
            </ScrollReveal>
          ))}
        </div>
      </div>
    </section>
  );
}
