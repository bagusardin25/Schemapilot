"use client";

import React, { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";

export interface SectionNavItem {
  id: string;
  num: string;
  title: string;
}

/**
 * "On this page" navigation with scroll-spy.
 * A wrapping chip row on small screens, a sticky rail from `lg` up.
 */
export function SectionNav({ items }: { items: SectionNavItem[] }) {
  const [activeId, setActiveId] = useState<string | null>(items[0]?.id ?? null);
  const visibleRef = useRef<Set<string>>(new Set());
  const idsKey = items.map((item) => item.id).join("|");

  useEffect(() => {
    const ids = idsKey.split("|").filter(Boolean);
    const visible = visibleRef.current;
    visible.clear();

    // A section counts as "current" while it crosses the band just under the sticky header.
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) visible.add(entry.target.id);
          else visible.delete(entry.target.id);
        }
        const first = ids.find((id) => visible.has(id));
        if (first) setActiveId(first);
      },
      { rootMargin: "-100px 0px -55% 0px" }
    );

    for (const id of ids) {
      const el = document.getElementById(id);
      if (el) observer.observe(el);
    }
    return () => observer.disconnect();
  }, [idsKey]);

  return (
    // Align to the start so the rail is only as tall as its links: a grid item stretched to
    // the full row height has no room to travel, and position: sticky would do nothing.
    <nav aria-label="On this page" className="lg:sticky lg:top-24 lg:self-start">
      <p className="hidden text-xs font-medium text-fg-subtle lg:block">On this page</p>
      <ol className="flex flex-wrap gap-2 lg:mt-3 lg:flex-col lg:gap-1">
        {items.map((item) => {
          const active = item.id === activeId;
          return (
            <li key={item.id}>
              <a
                href={`#${item.id}`}
                aria-current={active ? "location" : undefined}
                className={cn(
                  "flex min-h-9 items-center gap-2 rounded-lg border px-3 py-1.5 text-[13px] leading-snug transition-colors lg:rounded-none lg:border-0 lg:border-l lg:px-3 lg:py-1.5",
                  active
                    ? "border-fg/40 bg-fg/[0.07] font-medium text-fg lg:border-fg lg:bg-transparent"
                    : "border-line text-fg-muted hover:border-line-strong hover:text-fg"
                )}
              >
                <span className={cn("font-mono-code text-[11px]", active ? "text-fg-muted" : "text-fg-subtle")}>
                  {item.num}
                </span>
                <span>{item.title}</span>
              </a>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
