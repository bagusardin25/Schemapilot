"use client";

import { Moon, Sun } from "lucide-react";
import { cn } from "@/lib/utils";
import { useTheme } from "./useTheme";

/**
 * Light / dark switch. Both icons are always rendered and swapped with CSS, so the
 * correct one shows from the very first paint (no hydration flicker).
 */
export function ThemeToggle({ className }: { className?: string }) {
  const { theme, toggleTheme } = useTheme();
  const next = theme === "dark" ? "light" : "dark";
  const label = `Switch to ${next} theme`;

  return (
    <button
      type="button"
      onClick={toggleTheme}
      aria-label={label}
      title={label}
      className={cn("icon-btn", className)}
    >
      <Sun
        aria-hidden="true"
        className="h-[18px] w-[18px] transition-[transform,opacity] duration-300 dark:rotate-0 dark:scale-100 dark:opacity-100 light:-rotate-90 light:scale-50 light:opacity-0"
      />
      <Moon
        aria-hidden="true"
        className="absolute h-[18px] w-[18px] transition-[transform,opacity] duration-300 light:rotate-0 light:scale-100 light:opacity-100 dark:rotate-90 dark:scale-50 dark:opacity-0"
      />
    </button>
  );
}
