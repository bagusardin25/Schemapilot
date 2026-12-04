"use client";

import type { ReactNode } from "react";
import { MotionConfig } from "motion/react";
import { ThemeSync } from "@/components/theme/ThemeSync";

/**
 * App-wide client providers.
 * `reducedMotion="user"` makes every Motion animation honour the OS
 * "reduce motion" setting (transforms are skipped, opacity still fades).
 */
export function AppProviders({ children }: { children: ReactNode }) {
  return (
    <MotionConfig reducedMotion="user">
      <ThemeSync />
      {children}
    </MotionConfig>
  );
}
