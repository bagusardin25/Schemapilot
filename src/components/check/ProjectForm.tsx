"use client";

import { useId, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { ArrowRight } from "lucide-react";
import { cn } from "@/lib/utils";

const REPO = /^(?:https?:\/\/)?(?:www\.)?github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+/i;

/** The GitHub link field. On its own (landing page) it opens /check, which starts right away. */
export function ProjectForm({ onSubmit, initial = "", className }: { onSubmit?: (repo: string) => void; initial?: string; className?: string }) {
  const router = useRouter();
  const id = useId();
  const [repo, setRepo] = useState(initial);
  const [error, setError] = useState<string | null>(null);

  function submit(e: FormEvent) {
    e.preventDefault();
    const url = repo.trim();
    if (!REPO.test(url)) {
      setError(url ? "That is not a GitHub repository link. It looks like github.com/owner/repo." : "Paste the link of your project on GitHub first.");
      return;
    }
    setError(null);
    if (onSubmit) onSubmit(url);
    else router.push(`/check?repo=${encodeURIComponent(url)}&autorun=1`);
  }

  return (
    <form onSubmit={submit} noValidate className={className}>
      <label htmlFor={id} className="sr-only">
        GitHub link of a public Supabase project
      </label>
      <div className="flex flex-col gap-2.5 sm:flex-row">
        <input
          id={id}
          type="url"
          inputMode="url"
          autoComplete="off"
          spellCheck={false}
          value={repo}
          onChange={(e) => {
            setRepo(e.target.value);
            if (error) setError(null);
          }}
          placeholder="https://github.com/owner/repo"
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? `${id}-error` : undefined}
          className="field h-12 min-w-0 shrink-0 px-4 text-base sm:flex-1 sm:text-[15px]"
        />
        <button type="submit" className="primary-cta group inline-flex h-12 shrink-0 items-center justify-center gap-2 px-5 text-[15px]">
          Try to break in
          <ArrowRight className="h-4 w-4 transition-transform duration-200 group-hover:translate-x-0.5" aria-hidden="true" />
        </button>
      </div>
      <p id={`${id}-error`} role="alert" className={cn("mt-2 text-left text-[13px] text-bad", !error && "sr-only")}>
        {error}
      </p>
    </form>
  );
}
