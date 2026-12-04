import React from "react";
import { cn } from "@/lib/utils";

type Tone = "ok" | "violet" | "amber" | "bad" | "neutral";

const TONE_CLASS: Record<Tone, string> = {
  ok: "tone-ok",
  violet: "tone-violet",
  amber: "tone-amber",
  bad: "tone-bad",
  neutral: "tone-neutral",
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
        "tinted min-w-0",
        size === "lg" ? "rounded-2xl p-4" : "rounded-xl p-3",
        TONE_CLASS[tone],
        className
      )}
    >
      <dt className="tone-text font-mono-code text-[11px] font-semibold uppercase leading-tight">
        {label}
      </dt>
      <dd
        className={cn(
          "mt-1 font-display font-bold text-fg",
          size === "lg" ? "text-2xl sm:text-3xl" : "text-2xl"
        )}
      >
        {value}
      </dd>
      <dd className={cn("font-mono-code text-[11px] leading-snug", noteOk ? "text-ok" : "tone-text")}>
        {note}
      </dd>
    </div>
  );
}
