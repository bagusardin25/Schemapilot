import type { ActivityNote } from "@/lib/checks";
import { cn } from "@/lib/utils";

/** What each agent did. A note with detail opens to show it. */
export function ActivityList({ notes, live = false, className }: { notes: ActivityNote[]; live?: boolean; className?: string }) {
  return (
    <ol className={cn("space-y-3.5", className)}>
      {notes.map((n, i) => (
        <li key={i} className={cn("grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-4 text-[13px] leading-relaxed", live && "feed-in")}>
          <span className="font-medium text-fg">{n.agent}</span>
          <div className="min-w-0 text-fg-muted">
            <p className="wrap-anywhere">{n.message}</p>
            {(n.model || n.ms !== undefined) && (
              <p className="font-mono-code text-[11.5px] text-fg-subtle">
                {[n.model === "rule-engine" ? "rule engine" : n.model, n.ms !== undefined ? (n.ms >= 1000 ? `${(n.ms / 1000).toFixed(1)} s` : `${n.ms} ms`) : null].filter(Boolean).join(" · ")}
              </p>
            )}
            {n.detail && (
              <details className="mt-1">
                <summary className="w-fit rounded text-xs text-fg-subtle hover:text-fg">Show what it wrote</summary>
                <pre className="wrap-anywhere mt-1.5 max-h-56 overflow-y-auto whitespace-pre-wrap rounded-md border border-line bg-sunken p-3 font-mono-code text-[11.5px] leading-5">{n.detail}</pre>
              </details>
            )}
          </div>
        </li>
      ))}
    </ol>
  );
}
