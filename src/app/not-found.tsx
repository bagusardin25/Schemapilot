import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = {
  title: "Page not found",
};

export default function NotFound() {
  return (
    <div className="mx-auto flex min-h-[calc(100vh-74px)] max-w-xl flex-col items-center justify-center px-4 py-20 text-center">
      <p className="font-mono-code text-[13px] text-fg-subtle">404</p>
      <h1 className="metallic-heading mt-5 text-[38px] sm:text-[54px]">
        This page could not be found.
      </h1>
      <p className="mt-5 text-sm leading-relaxed text-fg-muted sm:text-base">
        The address may be mistyped, or the page has moved. The sandbox and every proof report
        are still one click away.
      </p>
      <div className="mt-8 flex w-full flex-col items-stretch justify-center gap-3 sm:w-auto sm:flex-row sm:items-center">
        <Link
          href="/playground"
          className="primary-cta inline-flex min-h-12 items-center justify-center px-6 py-3 text-[15px]"
        >
          Open the audit playground
        </Link>
        <Link href="/" className="btn-secondary min-h-12 px-6 py-3 text-[15px]">
          Back to home
        </Link>
      </div>
    </div>
  );
}
