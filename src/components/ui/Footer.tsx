import Link from "next/link";
import { SchemaPilotMark } from "./SchemaPilotMark";
import { FooterWordmark } from "./FooterWordmark";

const LINK_CLASS = "text-sm text-fg-muted transition-colors hover:text-fg";

const COLUMNS = [
  {
    id: "footer-product",
    title: "Product",
    links: [
      { href: "/playground", label: "Audit playground" },
      { href: "/scenarios", label: "Disaster scenarios" },
      { href: "/reports/rpt-flash-sale-01", label: "Sample proof report" },
    ],
  },
  {
    id: "footer-developers",
    title: "Developers",
    links: [
      { href: "/#api", label: "HTTP API and event stream" },
      { href: "/architecture#sandbox", label: "How the sandbox works" },
      { href: "/#faq", label: "FAQ" },
    ],
  },
  {
    id: "footer-architecture",
    title: "Architecture",
    links: [
      { href: "/architecture", label: "System overview" },
      { href: "/architecture#gates", label: "Verification gates" },
      { href: "/architecture#resilience", label: "Failover and guardrails" },
    ],
  },
  {
    id: "footer-sandbox",
    title: "Sandbox presets",
    links: [
      { href: "/playground?preset=flash-sale-lock&autorun=1", label: "Flash sale lock" },
      { href: "/playground?preset=saas-analytics-bottleneck", label: "SaaS analytics" },
      { href: "/playground?preset=fintech-ledger-migration", label: "Fintech ledger" },
    ],
  },
];

export function Footer() {
  return (
    <footer className="relative mt-24 overflow-hidden border-t border-line">
      <div className="mx-auto max-w-7xl px-4 py-14 sm:px-6 lg:px-8 lg:py-16">
        <div className="grid gap-12 lg:grid-cols-12">
          <div className="lg:col-span-4">
            <Link href="/" className="inline-flex items-center gap-2 rounded-md text-fg">
              <SchemaPilotMark className="h-6 w-6" />
              <span className="text-[15px] font-semibold tracking-[-0.01em]">SchemaPilot</span>
            </Link>
            <p className="mt-4 max-w-sm text-sm leading-relaxed text-fg-muted">
              Deterministic PostgreSQL migration verification and workload benchmarking inside
              ephemeral PGlite sandboxes — every change proven before it reaches production.
            </p>
          </div>

          <div className="grid grid-cols-2 gap-x-8 gap-y-10 sm:grid-cols-4 lg:col-span-8">
            {COLUMNS.map((column) => (
              <nav key={column.id} aria-labelledby={column.id}>
                <h2 id={column.id} className="text-sm font-medium text-fg">
                  {column.title}
                </h2>
                <ul className="mt-4 space-y-2.5">
                  {column.links.map((link) => (
                    <li key={link.href}>
                      <Link href={link.href} className={LINK_CLASS}>
                        {link.label}
                      </Link>
                    </li>
                  ))}
                </ul>
              </nav>
            ))}
          </div>
        </div>

        <div className="mt-14 flex flex-col gap-3 border-t border-line pt-6 text-[13px] text-fg-subtle sm:flex-row sm:items-center sm:justify-between">
          <p>© 2026 SchemaPilot. Autonomous PostgreSQL migration and workload guard.</p>
          <Link
            href="/architecture#live-health-heading"
            className="inline-flex min-h-6 items-center rounded text-fg-muted transition-colors hover:text-fg"
          >
            System status
          </Link>
        </div>
      </div>

      <FooterWordmark />
    </footer>
  );
}
