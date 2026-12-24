import { Check, CircleHelp, LockOpen } from "lucide-react";
import type { Cell } from "@/lib/checks";
import { cn } from "@/lib/utils";

/** Who gets through one door. `closed` marks a door that the fix has just shut. */
export function AccessCell({ cell, closed = false, className }: { cell: Cell | null; closed?: boolean; className?: string }) {
  if (!cell) return <span className={cn("text-[12.5px] text-fg-faint", className)}><span aria-hidden="true">–</span><span className="sr-only">Not tried</span></span>;
  const Icon = cell.verdict === "bad" ? LockOpen : cell.verdict === "ask" ? CircleHelp : closed ? Check : null;
  return (
    <span
      className={cn(
        "inline-flex min-h-6 items-center gap-1.5 rounded-md text-[12.5px] leading-tight",
        cell.verdict === "bad" && "tinted tone-bad px-1.5 font-medium text-bad",
        cell.verdict === "ask" && "tinted tone-amber px-1.5 font-medium text-amber-tint",
        cell.verdict === "fine" && (closed ? "font-medium text-ok" : "text-fg-muted"),
        className
      )}
    >
      {Icon && <Icon className="h-3 w-3 shrink-0" aria-hidden="true" />}
      <span className={cn(cell.label.length < 13 && "whitespace-nowrap")}>{cell.label}</span>
      {cell.verdict !== "fine" && <span className="sr-only">{cell.verdict === "bad" ? "(should not be possible)" : "(is that intended?)"}</span>}
    </span>
  );
}
