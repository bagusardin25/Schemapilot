import { Suspense } from "react";
import type { Metadata } from "next";
import { CheckConsole } from "@/components/check/CheckConsole";
import { SAMPLES } from "@/lib/samples";

export const metadata: Metadata = {
  title: "Check a project",
  description: "Paste the GitHub link of a Supabase project and watch a stranger try to break in, then get the rules that stop it.",
};

export default function CheckPage() {
  return (
    <Suspense
      fallback={
        <div role="status" className="flex min-h-[60vh] items-center justify-center px-4 text-sm text-fg-muted">
          Loading…
        </div>
      }
    >
      <CheckConsole samples={SAMPLES.map(({ id, title, about, mistake }) => ({ id, title, about, mistake }))} />
    </Suspense>
  );
}
