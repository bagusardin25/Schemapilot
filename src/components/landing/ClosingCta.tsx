import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { CrosshairRow, ScrollReveal } from "./ScrollPrimitives";

export function ClosingCta() {
  return (
    <section className="band relative overflow-hidden border-b-0">
      <div aria-hidden="true" className="blueprint-grid-center" />
      <CrosshairRow position="top" />

      <ScrollReveal className="relative mx-auto max-w-3xl px-4 py-24 text-center sm:px-6 sm:py-32">
        <h2 className="display-serif text-[clamp(2.4rem,5vw,4rem)] leading-[1.04] tracking-[-0.028em]">
          Verify your next migration <em className="italic">before it ships.</em>
        </h2>
        <p className="mx-auto mt-6 max-w-xl text-base leading-relaxed text-fg-muted sm:text-[17px]">
          Replay a recorded production disaster, or paste your own migration or a public
          pull request URL, and read the EXPLAIN plans and SHA-256 proofs as they arrive.
        </p>
        <div className="mt-9 flex flex-col items-stretch justify-center gap-3 sm:flex-row sm:items-center">
          <Link
            href="/playground"
            className="primary-cta inline-flex h-12 items-center justify-center px-6 text-[15px]"
          >
            Open the audit playground
          </Link>
          <Link href="/scenarios" className="btn-secondary group h-12 px-6 text-[15px]">
            Browse the scenarios
            <ArrowRight
              className="h-4 w-4 text-fg-subtle transition-transform duration-200 group-hover:translate-x-0.5"
              aria-hidden="true"
            />
          </Link>
        </div>
        <p className="mt-5 text-[13px] text-fg-subtle">No login required. Runs in a guest sandbox.</p>
      </ScrollReveal>
    </section>
  );
}
