"use client";

import React, { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { ArrowRight, Menu, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { ThemeToggle } from "@/components/theme/ThemeToggle";
import { SchemaPilotMark } from "./SchemaPilotMark";

const NAV_LINKS = [
  { href: "/playground", label: "Playground" },
  { href: "/scenarios", label: "Scenarios" },
  { href: "/architecture", label: "Architecture" },
  { href: "/reports/rpt-flash-sale-01", label: "Proof report" },
];

function isActive(pathname: string, href: string) {
  if (href.startsWith("/reports")) return pathname.startsWith("/reports");
  return pathname === href;
}

export function Navbar() {
  const pathname = usePathname();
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
    <header className="sticky top-0 z-50 w-full border-b border-line bg-canvas/85 backdrop-blur-md">
      <div className="mx-auto flex h-16 max-w-7xl items-center justify-between gap-4 px-4 sm:px-6 lg:px-8">
        <Link
          href="/"
          aria-label="SchemaPilot home"
          className="flex shrink-0 items-center gap-2 rounded-md text-fg"
        >
          <SchemaPilotMark className="h-6 w-6" />
          <span className="text-[15px] font-semibold tracking-[-0.01em]">SchemaPilot</span>
        </Link>

        <nav aria-label="Primary" className="hidden items-center gap-1 md:flex">
          {NAV_LINKS.map((item) => {
            const active = isActive(pathname, item.href);
            return (
              <Link
                key={item.href}
                href={item.href}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "whitespace-nowrap rounded-md px-3 py-2 text-sm transition-colors duration-150",
                  active ? "text-fg" : "text-fg-muted hover:text-fg"
                )}
              >
                {item.label}
              </Link>
            );
          })}
        </nav>

        {/* Right controls */}
        <div className="hidden items-center gap-2.5 md:flex">
          <ThemeToggle />
          <Link
            href="/playground"
            className="primary-cta hidden h-9 items-center whitespace-nowrap px-3.5 text-[13px] leading-none lg:inline-flex"
          >
            Launch sandbox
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
              <X className="h-4 w-4" aria-hidden="true" />
            ) : (
              <Menu className="h-4 w-4" aria-hidden="true" />
            )}
          </button>
        </div>
      </div>

      {/* Mobile Dropdown */}
      {mobileOpen && (
        <div
          id="mobile-nav"
          className="max-h-[calc(100dvh-64px)] overflow-y-auto border-t border-line bg-surface px-4 py-4 shadow-pop md:hidden"
        >
          <nav aria-label="Primary" className="flex flex-col gap-1">
            {NAV_LINKS.map((item) => {
              const active = isActive(pathname, item.href);
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  onClick={() => setOpenOn(null)}
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "flex min-h-11 items-center justify-between rounded-md px-3 py-2.5 text-sm transition-colors",
                    active
                      ? "bg-fg/[0.06] text-fg"
                      : "text-fg-muted hover:bg-fg/[0.04] hover:text-fg"
                  )}
                >
                  <span>{item.label}</span>
                  <ArrowRight className="h-4 w-4 opacity-50" aria-hidden="true" />
                </Link>
              );
            })}
          </nav>
          <Link
            href="/playground"
            onClick={() => setOpenOn(null)}
            className="primary-cta mt-4 flex min-h-11 items-center justify-center px-4 py-2.5 text-sm"
          >
            Launch sandbox
          </Link>
        </div>
      )}
    </header>
  );
}
