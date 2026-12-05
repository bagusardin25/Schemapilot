import React from "react";
import { cn } from "@/lib/utils";

type Tone = "ok" | "violet" | "amber" | "bad" | "neutral";

/** Only verdict tones colour the note; "violet" and "neutral" stay quiet. */
const NOTE_CLASS: Record<Tone, string> = {
  ok: "text-ok",
  violet: "text-fg-subtle",
  amber: "text-amber-tint",
  bad: "text-bad",
  neutral: "text-fg-subtle",
};

/**
 * One KPI: label, headline value, supporting note.
 * Renders <dt>/<dd>, so place tiles inside a <dl>.
 */
export function StatTile({
  tone,
  label,
  value,
  note,
  noteOk = false,
  size = "md",
  className,
}: {
  tone: Tone;
  label: string;
  value: React.ReactNode;
  note: React.ReactNode;
  /** Shows the note in the "pass" colour instead of the tile's tone. */
  noteOk?: boolean;
  size?: "md" | "lg";
  className?: string;
}) {
  return (
    <div
      className={cn(
        "min-w-0 rounded-lg border border-line bg-surface",
        size === "lg" ? "p-4" : "p-3.5",
        className
      )}
    >
      <dt className="text-xs leading-tight text-fg-subtle">{label}</dt>
      <dd
        className={cn(
          "mt-2 font-semibold leading-none tracking-[-0.02em] text-fg [font-variant-numeric:tabular-nums]",
          size === "lg" ? "text-[26px] sm:text-[30px]" : "text-2xl"
        )}
      >
        {value}
      </dd>
      <dd className={cn("mt-2 font-mono-code text-[11.5px] leading-snug", noteOk ? "text-ok" : NOTE_CLASS[tone])}>
        {note}
      </dd>
    </div>
  );
}
