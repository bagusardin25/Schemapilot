import type { Metadata } from "next";
import Link from "next/link";
import { ArrowUpRight, Compass, Terminal } from "lucide-react";

export const metadata: Metadata = {
  title: "Page not found",
};

export default function NotFound() {
  return (
    <div className="mx-auto flex min-h-[calc(100vh-74px)] max-w-xl flex-col items-center justify-center px-4 py-20 text-center">
      <span className="tinted tone-violet tone-text inline-flex items-center gap-2 rounded-full px-3.5 py-1 font-mono-code text-xs font-bold uppercase tracking-wider">
        <Compass className="h-3.5 w-3.5" aria-hidden="true" />
        Error 404
      </span>
      <h1 className="metallic-heading mt-5 text-[34px] font-bold leading-tight sm:text-[46px]">
        This page drifted out of orbit
      </h1>
      <p className="mt-3 text-sm leading-relaxed text-fg-muted sm:text-base">
        The address may be mistyped, or the page has moved. The sandbox and every proof report
        are still one click away.
      </p>
      <div className="mt-8 flex w-full flex-col items-stretch justify-center gap-3 sm:w-auto sm:flex-row sm:items-center">
        <Link
          href="/playground"
          className="primary-cta inline-flex min-h-12 items-center justify-center gap-2 px-6 py-3 text-sm"
        >
          <Terminal className="h-4 w-4" aria-hidden="true" />
          <span>Open Audit Playground</span>
          <ArrowUpRight className="h-4 w-4" aria-hidden="true" />
        </Link>
        <Link href="/" className="btn-secondary min-h-12 rounded-2xl px-6 py-3 text-sm">
          Back to home
        </Link>
      </div>
    </div>
  );
}
