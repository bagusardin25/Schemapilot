"use client";

import React, { useRef } from "react";
import type { LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";

export interface TabItem<T extends string> {
  id: T;
  label: string;
  icon?: LucideIcon;
}

export const tabDomId = (idBase: string, id: string) => `${idBase}-tab-${id}`;
export const panelDomId = (idBase: string, id: string) => `${idBase}-panel-${id}`;

interface TabListProps<T extends string> {
  /** Prefix for tab / panel ids; pair with tabPanelProps() on the panel. */
  idBase: string;
  /** Accessible name of the tab group */
  label: string;
  tabs: readonly TabItem<T>[];
  value: T;
  onChange: (id: T) => void;
  /** "segmented" = equal-width tray, "pills" = wrapping row */
  variant?: "segmented" | "pills";
  className?: string;
}

/**
 * Accessible tab list: role="tablist", roving tabindex, and
 * Left / Right / Home / End keyboard navigation.
 */
export function TabList<T extends string>({
  idBase,
  label,
  tabs,
  value,
  onChange,
  variant = "pills",
  className,
}: TabListProps<T>) {
  const listRef = useRef<HTMLDivElement>(null);

  function handleKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    const index = tabs.findIndex((t) => t.id === value);
    let nextIndex = index;

    if (event.key === "ArrowRight") nextIndex = (index + 1) % tabs.length;
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = tabs.length - 1;
    else return;

    event.preventDefault();
    const next = tabs[nextIndex];
    onChange(next.id);
    listRef.current
      ?.querySelector<HTMLElement>(`#${CSS.escape(tabDomId(idBase, next.id))}`)
      ?.focus();
  }

  return (
    <div
      ref={listRef}
      role="tablist"
      aria-label={label}
      onKeyDown={handleKeyDown}
      className={cn(
        variant === "segmented"
          ? "grid auto-cols-fr grid-flow-col gap-1 rounded-lg bg-fg/[0.05] p-1"
          : "flex flex-wrap gap-1",
        className
      )}
    >
      {tabs.map((tab) => {
        const selected = tab.id === value;
        const Icon = tab.icon;
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            id={tabDomId(idBase, tab.id)}
            aria-selected={selected}
            aria-controls={selected ? panelDomId(idBase, tab.id) : undefined}
            tabIndex={selected ? 0 : -1}
            onClick={() => onChange(tab.id)}
            className={cn(
              "inline-flex min-h-10 items-center justify-center gap-1.5 rounded-md text-center text-[13px] font-medium leading-tight transition-colors sm:min-h-9",
              variant === "segmented" ? "px-2.5 py-1.5" : "px-3 py-1.5",
              selected
                ? variant === "segmented"
                  ? "bg-surface text-fg shadow-raised dark:bg-fg/[0.12] dark:shadow-none"
                  : "bg-fg/[0.08] text-fg"
                : "text-fg-muted hover:text-fg"
            )}
          >
            {Icon && <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
            <span>{tab.label}</span>
          </button>
        );
      })}
    </div>
  );
}

/** Spread onto the element that shows the selected tab's content. */
export function tabPanelProps(idBase: string, id: string) {
  return {
    role: "tabpanel" as const,
    id: panelDomId(idBase, id),
    "aria-labelledby": tabDomId(idBase, id),
  };
}
