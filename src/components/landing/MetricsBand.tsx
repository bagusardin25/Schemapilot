import type { ReactNode } from "react";
import { FIELD_TEST as T, FUNCTION_TEST as F } from "@/lib/field-test";
import { AnimatedNumber, CrosshairRow, ScrollReveal } from "./ScrollPrimitives";

const METRICS: { value: ReactNode; label: string }[] = [
  {
    value: (
      <>
        <AnimatedNumber target={T.projectsOpen} />
        <span className="text-fg-subtle"> / {T.projects}</span>
      </>
    ),
    label: "public Supabase projects let a stranger in",
  },
  { value: <AnimatedNumber target={T.waysInWithoutAccount} delayMs={70} />, label: `of the ${T.waysIn} ways in work without an account` },
  {
    value: (
      <>
        <AnimatedNumber target={T.closed} delayMs={140} />
        <span className="text-fg-subtle"> / {T.waysIn}</span>
      </>
    ),
    label: "closed by a fix that passed all three gates",
  },
  {
    value: (
      <>
        <AnimatedNumber target={T.medianSeconds} decimals={1} delayMs={210} /> s
      </>
    ),
    label: "typical time per project, with the rule engine alone",
  },
];

export function MetricsBand() {
  return (
    <section aria-label="Results of the field test" className="relative border-b border-line">
      <div aria-hidden="true" className="blueprint-dots-soft" />
      <CrosshairRow position="top" />
      <CrosshairRow position="bottom" />
      <div className="relative mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        <dl className="grid grid-cols-2 lg:grid-cols-4">
          {METRICS.map((m, i) => (
            <div
              key={m.label}
              className={["min-w-0 pb-7 pt-9 sm:pt-11", i % 2 === 1 ? "border-l border-line pl-5 sm:pl-8" : "pr-5 sm:pr-8", i >= 2 ? "border-t border-line lg:border-t-0" : "", i === 2 ? "lg:border-l lg:pl-8" : ""].join(" ")}
            >
              <ScrollReveal delay={i * 0.06} y={10} className="flex flex-col-reverse justify-end gap-3">
                <dt className="max-w-[15rem] text-[13px] leading-relaxed text-fg-muted sm:text-sm">{m.label}</dt>
                <dd className="display-serif whitespace-nowrap text-[2.25rem] leading-none tracking-[-0.03em] [font-variant-numeric:lining-nums_tabular-nums] sm:text-[2.75rem]">{m.value}</dd>
              </ScrollReveal>
            </div>
          ))}
        </dl>
        <p className="border-t border-line py-4 text-[13px] leading-relaxed text-fg-subtle">
          Our own test on {T.date}: {T.projects} public GitHub projects the engine had not seen before, each rebuilt from its migration files. It reported {T.reported} ways in. We read every one against the project&apos;s SQL and count the {T.waysIn} that held up. A second test on {F.date} called the functions that skip the rules in {F.projects} other projects: {F.waysIn} ways in, all of them real, and all closed by a proven fix. We did not touch any live database, and we do not name the projects.
        </p>
      </div>
    </section>
  );
}
