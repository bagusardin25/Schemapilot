import Link from "next/link";
import { ProjectForm } from "@/components/check/ProjectForm";
import { CrosshairRow, ScrollReveal } from "./ScrollPrimitives";

export function ClosingCta() {
  return (
    <section aria-labelledby="closing-heading" className="band relative overflow-hidden border-b-0">
      <div aria-hidden="true" className="blueprint-grid-center" />
      <CrosshairRow position="top" />
      <ScrollReveal className="relative mx-auto max-w-3xl px-4 py-24 text-center sm:px-6 sm:py-32">
        <h2 id="closing-heading" className="display-serif text-[clamp(2.4rem,5vw,4rem)] leading-[1.04] tracking-[-0.028em]">
          Find out before <em className="italic">somebody else does.</em>
        </h2>
        <div className="mx-auto mt-10 max-w-xl">
          <ProjectForm />
        </div>
        <p className="mt-2 text-[13px] text-fg-subtle">
          Private project?{" "}
          <Link href="/check" className="link-quiet rounded text-fg-muted">
            Paste the SQL instead
          </Link>
        </p>
      </ScrollReveal>
    </section>
  );
}
