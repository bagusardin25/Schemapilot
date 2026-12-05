"use client";

import React, { useEffect, useRef, useState } from "react";
import { Check, Link2 } from "lucide-react";
import { cn, copyText } from "@/lib/utils";

/** Copies the current page URL (e.g. a proof-report permalink) to the clipboard. */
export function CopyLinkButton({
  label = "Copy link",
  className,
}: {
  label?: string;
  className?: string;
}) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);

  async function handleCopy() {
    const ok = await copyText(window.location.href);
    setState(ok ? "copied" : "failed");
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setState("idle"), 1800);
  }

  return (
    <button
      type="button"
      onClick={handleCopy}
      className={cn("btn-secondary min-h-10 px-4 py-2 text-[13px]", className)}
    >
      {state === "copied" ? (
        <Check className="h-3.5 w-3.5 text-ok" aria-hidden="true" />
      ) : (
        <Link2 className="h-3.5 w-3.5 text-fg-subtle" aria-hidden="true" />
      )}
      <span>{state === "copied" ? "Link copied" : state === "failed" ? "Copy failed" : label}</span>
      <span className="sr-only" role="status">
        {state === "copied" ? "Report link copied to clipboard" : ""}
      </span>
    </button>
  );
}
