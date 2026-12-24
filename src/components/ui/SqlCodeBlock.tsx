"use client";

import React, { useEffect, useRef, useState } from "react";
import { Copy, Check } from "lucide-react";
import { cn, copyText } from "@/lib/utils";
import { highlightLine, type CodeLanguage } from "./highlight";

const BADGE_TONES: Record<string, string> = {
  neutral: "tone-neutral",
  danger: "tone-bad",
  emerald: "tone-ok",
  amber: "tone-amber",
  purple: "tone-violet",
};

export function SqlCodeBlock({
  code,
  title,
  badge,
  badgeTone = "neutral",
  language = "sql",
  maxHeight = "max-h-[340px]",
  className,
}: {
  code: string;
  title?: string;
  badge?: string;
  badgeTone?: "neutral" | "danger" | "emerald" | "amber" | "purple";
  language?: CodeLanguage;
  maxHeight?: string;
  className?: string;
}) {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const resetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lines = code.trim().split("\n");

  useEffect(() => {
    return () => {
      if (resetTimer.current) clearTimeout(resetTimer.current);
    };
  }, []);

  async function handleCopy() {
    const ok = await copyText(code);
    setCopyState(ok ? "copied" : "failed");
    if (resetTimer.current) clearTimeout(resetTimer.current);
    resetTimer.current = setTimeout(() => setCopyState("idle"), 1800);
  }

  return (
    <div
      className={cn(
        "min-w-0 overflow-hidden rounded-lg border border-line bg-sunken",
        className
      )}
    >
      {(title || badge) && (
        <div className="flex items-center justify-between gap-3 border-b border-line bg-surface px-3.5 py-2">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
            {title && (
              <span className="wrap-anywhere text-xs font-medium text-fg">
                {title}
              </span>
            )}
            {badge && (
              <span
                className={cn(
                  "badge",
                  badgeTone !== "neutral" && "tinted",
                  BADGE_TONES[badgeTone]
                )}
              >
                {badge}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex min-h-8 shrink-0 items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-fg-muted transition-colors hover:bg-fg/[0.06] hover:text-fg"
          >
            {copyState === "copied" ? (
              <>
                <Check className="h-3.5 w-3.5 text-ok" aria-hidden="true" />
                <span>Copied</span>
              </>
            ) : (
              <>
                <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{copyState === "failed" ? "Copy failed" : "Copy"}</span>
              </>
            )}
            <span className="sr-only" role="status">
              {copyState === "copied" ? `${title ?? "Code"} copied to clipboard` : ""}
            </span>
          </button>
        </div>
      )}

      <div
        role="region"
        aria-label={title ?? "Code sample"}
        tabIndex={0}
        className={cn("overflow-auto p-3.5 font-mono-code text-[12.5px] leading-6", maxHeight)}
      >
        {lines.map((line, idx) => (
          <div key={idx} className="flex gap-3.5 rounded px-1 hover:bg-fg/[0.04]">
            <span
              aria-hidden="true"
              className="w-6 shrink-0 select-none text-right text-[11px] text-fg-faint"
            >
              {idx + 1}
            </span>
            <pre className="wrap-anywhere min-w-0 whitespace-pre-wrap">
              {highlightLine(line, language)}
            </pre>
          </div>
        ))}
      </div>
    </div>
  );
}
