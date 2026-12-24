import type { CSSProperties } from "react";
import Link from "next/link";
import { ProjectForm } from "@/components/check/ProjectForm";
import { BRAND } from "@/lib/brand";
import { RECORDED } from "@/lib/samples/recorded";
import { AccessReplay } from "./AccessReplay";

const stagger = (index: number) => ({ "--i": index }) as CSSProperties;

export function HeroSection() {
  return (
    <section className="relative overflow-hidden border-b border-line">
      <div aria-hidden="true" className="blueprint-grid-top" />
      <div aria-hidden="true" className="hero-wash" />

      <div className="relative mx-auto max-w-7xl px-4 pb-16 pt-14 sm:px-6 sm:pb-20 sm:pt-20 lg:px-8 lg:pt-24">
        <div className="mx-auto max-w-3xl text-center">
          <h1 style={stagger(0)} className="rise-in display-serif text-[clamp(2.6rem,6.2vw,4.75rem)] leading-[1.03] tracking-[-0.03em]">
            Can a stranger read <em className="italic">your customers&apos; data?</em>
          </h1>
          <p style={stagger(1)} className="rise-in mx-auto mt-6 max-w-2xl text-[17px] leading-[1.65] text-fg-muted sm:text-lg sm:leading-[1.6]">
            {BRAND.name} rebuilds your Supabase app in a throwaway database, signs up as a stranger and really tries to break in. Then it writes the rules that
            stop it, and proves your app still works.
          </p>

          <div style={stagger(2)} className="rise-in mx-auto mt-9 max-w-xl">
            <ProjectForm />
          </div>
          <p style={stagger(3)} className="rise-in mt-2 text-[13px] text-fg-subtle">
            No login, and nothing touches your live database. No project at hand?{" "}
            <Link href="/check?sample=clinic-bookings&autorun=1" className="link-quiet rounded text-fg-muted">
              Watch it break into a clinic
            </Link>
          </p>
        </div>

        <div style={stagger(4)} className="rise-in mx-auto mt-14 max-w-6xl sm:mt-16">
          <AccessReplay report={RECORDED["clinic-bookings"]} />
        </div>
      </div>
    </section>
  );
}
