"use client";

import React, { useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import { copyText } from "@/lib/utils";

/** Copies a report's pull-request review (Markdown) to the clipboard. */
export function CopyPrCommentButton({ markdown }: { markdown: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);

  async function handleCopy() {
    const ok = await copyText(markdown);
    setState(ok ? "copied" : "failed");
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setState("idle"), 1800);
  }

  return (
    <button type="button" onClick={handleCopy} className="btn-secondary min-h-10 px-4 py-2 text-[13px]">
      {state === "copied" ? (
        <Check className="h-3.5 w-3.5 text-ok" aria-hidden="true" />
      ) : (
        <Copy className="h-3.5 w-3.5 text-fg-subtle" aria-hidden="true" />
      )}
      <span>{state === "copied" ? "Comment copied" : state === "failed" ? "Copy failed" : "Copy PR comment"}</span>
      <span className="sr-only" role="status">
        {state === "copied" ? "Pull request comment copied to clipboard" : ""}
      </span>
    </button>
  );
}
