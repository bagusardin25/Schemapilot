import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { CrosshairRow, ScrollReveal } from "./ScrollPrimitives";

const STEPS = [
  { title: "Rebuild", body: "Your migration files run in a fresh PostgreSQL that lives in memory and is thrown away afterwards." },
  { title: "Move in", body: "Alice and Sam sign up the way your app does it. They do not know each other. Every table gets rows for both." },
  { title: "Break in", body: "Sam, and a visitor without an account, send every request your API would accept: read, change, delete, add." },
  { title: "Judge", body: "A product list may be public, a medical record may not. What only you can know comes back as a question, not as an accusation." },
  { title: "Repair", body: "A model writes the smallest set of rules that closes the doors. When it fails twice, a rule engine takes over." },
  { title: "Prove", body: "The same requests again. All break-ins must fail, everything Alice did before must still work, and the rollback must restore the old rules exactly." },
];

export function StepsSection() {
  return (
    <section aria-labelledby="steps-heading" className="band relative py-24 sm:py-28">
      <div aria-hidden="true" className="blueprint-grid-right" />
      <CrosshairRow position="top" />
      <CrosshairRow position="bottom" />
      <div className="relative mx-auto grid max-w-7xl grid-cols-1 gap-14 px-4 sm:px-6 lg:grid-cols-12 lg:gap-12 lg:px-8">
        <ScrollReveal className="min-w-0 lg:sticky lg:top-28 lg:col-span-5 lg:self-start">
          <h2 id="steps-heading" className="display-serif text-[clamp(2.1rem,3.6vw,3rem)]">
            It does not guess. It tries.
          </h2>
          <p className="mt-5 max-w-md text-base leading-relaxed text-fg-muted">
            Reading rules and spotting the hole is what tired people get wrong. So nothing here is decided by reading. The database is asked, as the person who
            should not get in, and its answer counts.
          </p>
          <p className="mt-4 max-w-md text-base leading-relaxed text-fg-muted">
            AI models judge what each table is for and write the fix. They have no say in whether it is good enough.
          </p>
          <Link href="/architecture" className="group mt-7 inline-flex min-h-9 items-center gap-1.5 rounded text-sm font-medium text-fg">
            <span className="link-quiet">How it works in detail</span>
            <ArrowRight className="h-3.5 w-3.5 text-fg-subtle transition-transform duration-200 group-hover:translate-x-0.5" aria-hidden="true" />
          </Link>
        </ScrollReveal>

        <ol className="min-w-0 border-t border-line lg:col-span-7">
          {STEPS.map((s, i) => (
            <li key={s.title} className="border-b border-line py-6">
              <ScrollReveal y={10} className="grid grid-cols-[2.25rem_minmax(0,1fr)] sm:grid-cols-[3rem_9rem_minmax(0,1fr)] sm:gap-x-4">
                <span className="pt-1 font-mono-code text-xs text-fg-subtle">{String(i + 1).padStart(2, "0")}</span>
                <h3 className="text-[17px] font-medium tracking-[-0.01em] text-fg">{s.title}</h3>
                <p className="col-start-2 mt-1.5 text-[15px] leading-relaxed text-fg-muted sm:col-start-3 sm:mt-0">{s.body}</p>
              </ScrollReveal>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}
