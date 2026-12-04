"use client";

import React, { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Menu, X, Terminal, ArrowUpRight, ShieldCheck } from "lucide-react";
import { cn } from "@/lib/utils";
import { ThemeToggle } from "@/components/theme/ThemeToggle";
import { SchemaPilotMark } from "./SchemaPilotMark";

const NAV_LINKS = [
  { href: "/playground", label: "Playground" },
  { href: "/scenarios", label: "Scenarios" },
  { href: "/architecture", label: "Architecture" },
  { href: "/reports/rpt-flash-sale-01", label: "Live Proof" },
];

function isActive(pathname: string, href: string) {
  if (href.startsWith("/reports")) return pathname.startsWith("/reports");
  return pathname === href;
}

export function Navbar() {
  const pathname = usePathname();
  // The menu remembers the page it was opened on, so navigating away closes it by itself.
  const [openOn, setOpenOn] = useState<string | null>(null);
  const mobileOpen = openOn === pathname;
  const menuButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!mobileOpen) return;

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpenOn(null);
      menuButtonRef.current?.focus();
    };

    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [mobileOpen]);

  return (
    <header className="sticky top-0 z-50 w-full border-b border-line bg-canvas/75 backdrop-blur-xl">
      <div className="mx-auto flex h-[74px] max-w-7xl items-center justify-between gap-3 px-4 sm:px-6 lg:px-8">
        {/* Left Wordmark */}
        <Link
          href="/"
          aria-label="SchemaPilot home"
          className="group flex shrink-0 items-center gap-2.5 rounded-lg"
        >
          <SchemaPilotMark className="h-8 w-8 transition-transform duration-300 group-hover:scale-105" />
          <span className="flex flex-col">
            <span className="font-display text-[17px] font-bold tracking-tight text-fg">
              schemapilot
            </span>
            <span className="hidden text-[11px] font-semibold uppercase tracking-[0.14em] text-violet sm:inline-block">
              Postgres Proof Guard
            </span>
          </span>
        </Link>

        {/* Desktop Navigation */}
        <div className="hidden items-center gap-3 md:flex lg:gap-4">
          <nav
            aria-label="Primary"
            className="flex items-center gap-1 rounded-full border border-line bg-surface/70 px-2 py-1.5 backdrop-blur-md"
          >
            {NAV_LINKS.map((item) => {
              const active = isActive(pathname, item.href);
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "rounded-full px-3.5 py-1.5 text-[13.5px] font-semibold transition-colors duration-200",
                    active
                      ? "bg-brand/12 text-violet ring-1 ring-violet/45 dark:bg-brand/30 dark:text-fg"
                      : "text-fg-muted hover:bg-fg/[0.06] hover:text-fg"
                  )}
                >
                  {item.label}
                </Link>
              );
            })}
          </nav>

          {/* Status pill */}
          <div className="tinted tone-ok tone-text hidden items-center gap-2 rounded-full px-3 py-1 text-xs font-semibold xl:flex">
            <span className="relative flex h-2 w-2">
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-ok-solid opacity-75 motion-reduce:hidden" />
              <span className="relative inline-flex h-2 w-2 rounded-full bg-ok-solid" />
            </span>
            PGlite Sandbox Ready
          </div>

          <ThemeToggle />

          {/* Signature Dual-Glow Pill CTA */}
          <Link
            href="/playground"
            className="primary-cta hidden items-center gap-2 px-5 py-2.5 text-[13.5px] leading-none lg:inline-flex"
          >
            <Terminal className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Launch Sandbox</span>
            <ArrowUpRight className="h-3.5 w-3.5 opacity-70" aria-hidden="true" />
          </Link>
        </div>

        {/* Mobile controls */}
        <div className="flex items-center gap-2 md:hidden">
          <ThemeToggle />
          <button
            ref={menuButtonRef}
            type="button"
            onClick={() => setOpenOn(mobileOpen ? null : pathname)}
            className="icon-btn text-fg"
            aria-label={mobileOpen ? "Close navigation menu" : "Open navigation menu"}
            aria-expanded={mobileOpen}
            aria-controls="mobile-nav"
          >
            {mobileOpen ? (
              <X className="h-5 w-5" aria-hidden="true" />
            ) : (
              <Menu className="h-5 w-5" aria-hidden="true" />
            )}
          </button>
        </div>
      </div>

      {/* Mobile Dropdown */}
      {mobileOpen && (
        <div
          id="mobile-nav"
          className="max-h-[calc(100dvh-74px)] overflow-y-auto border-t border-line bg-surface px-4 py-4 shadow-pop md:hidden"
        >
          <nav aria-label="Primary" className="flex flex-col gap-2">
            {NAV_LINKS.map((item) => {
              const active = isActive(pathname, item.href);
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  onClick={() => setOpenOn(null)}
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "flex min-h-12 items-center justify-between rounded-xl px-4 py-3 text-sm font-semibold transition-colors",
                    active
                      ? "bg-brand/12 text-violet ring-1 ring-violet/45 dark:bg-brand/25 dark:text-fg"
                      : "text-fg-muted hover:bg-fg/[0.06] hover:text-fg"
                  )}
                >
                  <span>{item.label}</span>
                  <ArrowUpRight className="h-4 w-4 opacity-60" aria-hidden="true" />
                </Link>
              );
            })}
          </nav>
          <div className="tinted tone-ok tone-text mt-3 flex items-center gap-2 rounded-xl px-4 py-2.5 text-xs font-medium">
            <ShieldCheck className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>3 Deterministic Gates · Ephemeral PGlite Sandbox</span>
          </div>
          <Link
            href="/playground"
            onClick={() => setOpenOn(null)}
            className="primary-cta mt-3 flex min-h-12 items-center justify-center gap-2 px-5 py-3 text-sm"
          >
            <Terminal className="h-4 w-4" aria-hidden="true" />
            <span>Launch Audit Sandbox</span>
          </Link>
        </div>
      )}
    </header>
  );
}
