"use client";

import Link from "next/link";
import { rerunHref, type CheckReport } from "@/lib/checks";

/** The one answer that settles most doubts. Answering runs the check again. */
export function SignupQuestion({ report, onAnswer }: { report: CheckReport; onAnswer?: (signup: "open" | "closed") => void }) {
  const options = [
    { id: "open", label: "Yes, anybody can sign up" },
    { id: "closed", label: "No, I invite people" },
  ] as const;
  const linkable = rerunHref(report) !== null;
  return (
    <div>
      <h3 className="text-[15px] font-medium text-fg">Can anybody create an account in this app?</h3>
      <p className="mt-1.5 max-w-xl text-sm leading-relaxed text-fg-muted">
        {onAnswer || linkable ? "Your answer runs the check again with that in mind." : "Paste the SQL again on the check page and answer there to settle this."}
      </p>
      {(onAnswer || linkable) && (
        <div className="mt-4 flex flex-wrap gap-2.5">
          {options.map((o) =>
            onAnswer ? (
              <button key={o.id} type="button" onClick={() => onAnswer(o.id)} className="btn-secondary min-h-10 px-4 text-[13px]">
                {o.label}
              </button>
            ) : (
              <Link key={o.id} href={rerunHref(report, o.id)!} className="btn-secondary min-h-10 px-4 text-[13px]">
                {o.label}
              </Link>
            )
          )}
        </div>
      )}
    </div>
  );
}
