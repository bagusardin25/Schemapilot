import Link from "next/link";
import { BRAND } from "@/lib/brand";
import { BrandMark } from "./BrandMark";
import { FooterWordmark } from "./FooterWordmark";

const LINK_CLASS = "text-sm text-fg-muted transition-colors hover:text-fg";

const COLUMNS = [
  {
    id: "footer-product",
    title: "Product",
    links: [
      { href: "/check", label: "Check a project" },
      { href: "/examples", label: "Examples" },
      { href: "/#faq", label: "Questions" },
    ],
  },
  {
    id: "footer-reports",
    title: "Sample reports",
    links: [
      { href: "/reports/clinic-bookings", label: "Clinic bookings" },
      { href: "/reports/online-shop", label: "Online shop" },
      { href: "/reports/team-invoices", label: "Team invoices" },
    ],
  },
  {
    id: "footer-how",
    title: "How it works",
    links: [
      { href: "/architecture", label: "Overview" },
      { href: "/architecture#gates", label: "The three gates" },
      { href: "/architecture#agents", label: "What the AI does" },
      { href: "/#api", label: "Terminal and HTTP" },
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
              <BrandMark className="h-6 w-6" />
              <span className="text-[15px] font-semibold tracking-[-0.01em]">{BRAND.name}</span>
            </Link>
            <p className="mt-4 max-w-sm text-sm leading-relaxed text-fg-muted">
              {BRAND.tagline}.
            </p>
          </div>

          <div className="grid grid-cols-2 gap-x-8 gap-y-10 sm:grid-cols-3 lg:col-span-7 lg:col-start-6">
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
          <p>© 2026 {BRAND.name}. Not affiliated with Supabase.</p>
          <Link
            href="/architecture#status"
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
