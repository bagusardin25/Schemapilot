import React, { Suspense } from "react";
import type { Metadata } from "next";
import { PlaygroundConsole } from "@/components/playground/PlaygroundConsole";

export const metadata: Metadata = {
  title: "Audit Playground",
  description:
    "Run autonomous PostgreSQL migration & workload audits inside an isolated ephemeral PGlite sandbox with 3 deterministic verification gates.",
};

export default function PlaygroundPage() {
  return (
    <Suspense
      fallback={
        <div
          role="status"
          className="flex min-h-[60vh] items-center justify-center px-4 text-center font-mono-code text-sm text-violet"
        >
          Initializing PostgreSQL Sandbox Console...
        </div>
      }
    >
      <PlaygroundConsole />
    </Suspense>
  );
}
