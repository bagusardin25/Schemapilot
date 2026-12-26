import type { ReactNode } from "react";
import { Plus } from "lucide-react";
import { config } from "@/server/config";
import { CrosshairRow, ScrollReveal } from "./ScrollPrimitives";

const QUESTIONS: { q: string; a: ReactNode }[] = [
  {
    q: "Do you connect to my live database?",
    a: "No. Only your migration files are read, from a public GitHub repository or from the SQL you paste. They run in a PostgreSQL that lives in memory for a few seconds, filled with made-up people.",
  },
  {
    q: "What if my live database differs from my migrations?",
    a: "Then the result describes your migrations, not your live app. If you change rules in the Supabase dashboard, run supabase db pull first so the files catch up, or paste the output of supabase db dump.",
  },
  {
    q: "Can I trust a fix written by AI?",
    a: "You do not have to. A fix is only shown after it passed three tests that no model takes part in: every break-in fails, everything the right people could do still works, and the rollback restores the old rules exactly. A model may only write access rules; anything else it writes is refused before it runs.",
  },
  {
    q: "What if a door is open on purpose?",
    a: "Then say so. Some tables are meant for everybody, and a database cannot tell which. Where it is not obvious, the report asks instead of accusing. Answer \"leave it open\" or \"close it\", run it again, and the fix follows your answer.",
  },
  {
    q: "Supabase already warns me about missing rules. Why this?",
    a: "Its advisor reads your settings and flags tables with protection switched off, among other things. It reads; it does not log in as another customer and try. This does, and it hands you a fix that has been tried too.",
  },
  {
    q: "What does it not check?",
    a: "Storage buckets and Edge Functions. Database functions that the API offers are called and judged by what they do, except for the ones that only return a total or a yes or no. A clean result means strangers stayed out of your tables, views and functions, not that the whole app is safe.",
  },
  {
    q: "Who sees my result?",
    a: "You. A report describes open doors, so the server does not store it and it has no public link. It is kept in the browser that ran the check, the last ten of them.",
  },
  {
    q: "What does it cost?",
    a: `Nothing here, and there is no login. The limit is ${config.checksPerHour} checks per hour; the first ${config.aiChecksPerHour} use AI models, the rest run on the rule engine. The three tests are the same for both.`,
  },
];

export function FaqSection() {
  return (
    <section id="faq" aria-labelledby="faq-heading" className="relative scroll-mt-16 border-t border-line py-24 sm:py-28">
      <CrosshairRow position="top" />
      <div className="mx-auto grid max-w-7xl grid-cols-1 gap-12 px-4 sm:px-6 lg:grid-cols-12 lg:px-8">
        <ScrollReveal className="min-w-0 lg:col-span-4">
          <h2 id="faq-heading" className="display-serif text-[clamp(2.1rem,3.6vw,3rem)]">
            Fair questions.
          </h2>
        </ScrollReveal>
        <div className="min-w-0 border-t border-line lg:col-span-8">
          {QUESTIONS.map((item, i) => (
            <ScrollReveal key={item.q} delay={i * 0.04} y={10}>
              <details className="faq-item group border-b border-line">
                <summary className="flex items-start justify-between gap-6 rounded py-5 text-left">
                  <h3 className="text-[17px] font-medium leading-snug tracking-[-0.01em] text-fg">{item.q}</h3>
                  <Plus className="faq-icon mt-1 h-4 w-4 shrink-0 text-fg-subtle" strokeWidth={1.75} aria-hidden="true" />
                </summary>
                <p className="max-w-2xl pb-6 pr-10 text-[15px] leading-[1.7] text-fg-muted">{item.a}</p>
              </details>
            </ScrollReveal>
          ))}
        </div>
      </div>
    </section>
  );
}
