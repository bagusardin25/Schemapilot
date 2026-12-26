import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { highlightLine } from "@/components/ui/highlight";
import { ScrollReveal } from "./ScrollPrimitives";

/** Six mistakes, in the words of the example projects they come from. */
const MISTAKES = [
  {
    title: "A table without rules",
    body: "A new table goes in later, and nobody switches its protection on. Everybody with the public key can read it, change it and empty it.",
    code: "create table medical_records (\n  patient_id uuid, diagnosis text, …\n);\n-- enable row level security: missing",
    report: "clinic-bookings",
    example: "Clinic bookings",
  },
  {
    title: "A rule that says one thing and does another",
    body: "The name says it is for the server. The rule never says so, and applies to every visitor.",
    code: 'create policy "Service role can manage payments"\n  on payments for all\n  using (true) with check (true);',
    report: "clinic-bookings",
    example: "Clinic bookings",
  },
  {
    title: "A view that walks around the lock",
    body: "The orders table is locked. A view on top of it runs with its creator's rights, so the lock does not count.",
    code: "create view order_overview as\n  select o.shipping_address, p.email, …\n  from orders o join profiles p …;",
    report: "online-shop",
    example: "Online shop",
  },
  {
    title: "People who promote themselves",
    body: "Everybody may edit their own profile. The admin flag is a column of that profile.",
    code: "update profiles set role = 'admin'\n  where id = auth.uid();\n-- 1 row was changed",
    report: "online-shop",
    example: "Online shop",
  },
  {
    title: "A function that never asks who is calling",
    body: "Every table is locked. A function written for the payment webhook runs with full rights, and the API offers it to everybody.",
    code: "select add_credits(\n  p_user_id => '…', p_amount => 1000);\n-- 1005",
    report: "image-studio",
    example: "Image studio",
  },
  {
    title: "A check that forgets people without an account",
    body: "Somebody else's purchase is refused. Without an account the comparison is neither true nor false, so nothing is refused at all.",
    code: "if v_owner <> auth.uid() then\n  raise exception 'This is not your purchase';\nend if;",
    report: "image-studio",
    example: "Image studio",
  },
];

export function MistakesSection() {
  return (
    <section aria-labelledby="mistakes-heading" className="relative py-24 sm:py-28">
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        <ScrollReveal className="max-w-2xl">
          <h2 id="mistakes-heading" className="display-serif text-[clamp(2.1rem,3.6vw,3rem)]">
            Every visitor holds a key. The rules are the only lock.
          </h2>
          <p className="mt-5 text-base leading-relaxed text-fg-muted">
            A Supabase app talks to its database straight from the browser, with a key that anybody can copy. What that key opens is decided by rules in the
            database. Tools that write apps for you write those rules too, and these six mistakes look fine until somebody tries the door.
          </p>
        </ScrollReveal>

        <ul className="mt-14 grid grid-cols-1 border-t border-line md:grid-cols-2">
          {MISTAKES.map((m, i) => (
            <li key={m.title} className={["min-w-0 border-b border-line py-9", i % 2 === 1 ? "md:border-l md:pl-10" : "md:pr-10"].join(" ")}>
              <ScrollReveal delay={(i % 2) * 0.06} y={10} className="flex h-full flex-col">
                <h3 className="text-[17px] font-medium tracking-[-0.01em] text-fg">{m.title}</h3>
                <p className="mt-2 max-w-md text-[15px] leading-relaxed text-fg-muted">{m.body}</p>
                <pre className="mt-5 flex-1 overflow-x-auto rounded-lg border border-line bg-sunken px-4 py-3.5 font-mono-code text-[12.5px] leading-6">
                  {m.code.split("\n").map((line, k) => (
                    <span key={k} className="block">
                      {highlightLine(line)}
                    </span>
                  ))}
                </pre>
                <Link href={`/reports/${m.report}`} className="group mt-4 inline-flex min-h-8 w-fit items-center gap-1.5 rounded text-[13px] text-fg">
                  <span className="link-quiet">See it in {m.example}</span>
                  <ArrowRight className="h-3.5 w-3.5 text-fg-subtle transition-transform duration-200 group-hover:translate-x-0.5" aria-hidden="true" />
                </Link>
              </ScrollReveal>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
