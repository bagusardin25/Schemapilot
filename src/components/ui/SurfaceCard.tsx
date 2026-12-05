import React from "react";
import { cn } from "@/lib/utils";

/**
 * Flat hairline card. Its border firms up on hover/focus when it holds a link or button
 * (use `.stretched` on that control to make the whole card clickable).
 */
export function SurfaceCard({
  children,
  className,
  innerClassName,
}: {
  children: React.ReactNode;
  className?: string;
  innerClassName?: string;
}) {
  return (
    <div className={cn("card card-interactive group relative h-full", className)}>
      <div className={cn("relative h-full", innerClassName)}>{children}</div>
    </div>
  );
}
