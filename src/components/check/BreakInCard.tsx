import { Check, LockOpen } from "lucide-react";
import { findingDomId, type FindingReport } from "@/lib/checks";
import type { BreakIn } from "@/server/access/types";
import { cn } from "@/lib/utils";
import { highlightLine } from "@/components/ui/highlight";

const DONE: Record<BreakIn["op"], [string, string]> = {
  read: ["row came back", "rows came back"],
  change: ["row was changed", "rows were changed"],
  delete: ["row was deleted", "rows were deleted"],
  add: ["row was added", "rows were added"],
};
export const ACTOR_LABEL: Record<BreakIn["actor"], string> = { visitor: "A visitor without an account", stranger: "Sam, another customer", teammate: "Tess, an ordinary member of the team" };
const SEVERITY_TONE = { critical: "tone-bad", high: "tone-amber", medium: "tone-neutral" } as const;

/** Values first, keys last: the point is what a stranger gets to see. */
function fieldsOf(b: BreakIn, columns: string[]): [string, unknown][] {
  const all = Object.entries(b.before.row ?? {});
  const dull = ([k, v]: [string, unknown]) => Number(/^id$|_id$|_at$/.test(k) || typeof v === "boolean") - (columns.includes(k) ? 2 : 0);
  const telling = all.filter((e) => dull(e) <= 0);
  return (telling.length > 1 ? telling : all).sort((x, y) => dull(x) - dull(y)).slice(0, 6);
}

function answerAfter(f: FindingReport): string {
  const a = f.breakIn?.after;
  if (!a) return "";
  if (f.kind === "column_leak") return `${f.columns.join(", ")} no longer ${f.columns.length === 1 ? "comes" : "come"} back.`;
  if (a.refused) return `Refused: ${a.refused}`;
  return f.breakIn!.op === "read" ? "0 rows came back" : "0 rows affected";
}

/** One way in: what is wrong, the request that proved it and the database's answer, then and now. */
export function BreakInCard({ finding: f }: { finding: FindingReport }) {
  const b = f.breakIn;
  return (
    <li id={findingDomId(f.id)} className="scroll-mt-24 grid grid-cols-1 gap-x-10 gap-y-5 border-b border-line py-8 first:pt-0 last:border-b-0 lg:grid-cols-12">
      <div className="min-w-0 lg:col-span-5">
        <div className="flex flex-wrap items-center gap-2">
          <span className={cn("badge capitalize", f.severity !== "medium" && "tinted", SEVERITY_TONE[f.severity])}>{f.severity}</span>
          {f.fixed && (
            <span className="badge tinted tone-ok">
              <Check className="h-3 w-3" aria-hidden="true" />
              Closed by the fix
            </span>
          )}
        </div>
        <h3 className="mt-3 text-[17px] font-medium leading-snug tracking-[-0.01em] text-fg">{f.title}</h3>
        <p className="mt-2 text-sm leading-relaxed text-fg-muted">{f.cause}</p>
      </div>

      {b && (
        <div className="min-w-0 self-start overflow-hidden rounded-lg border border-line bg-sunken lg:col-span-7">
          <p className="border-b border-line bg-surface px-4 py-2 text-xs text-fg-muted">{ACTOR_LABEL[b.actor]} sends</p>
          <pre className="wrap-anywhere whitespace-pre-wrap px-4 py-3 font-mono-code text-[12.5px] leading-6">{b.sql.split("\n").map((line, i) => <span key={i} className="block">{highlightLine(line)}</span>)}</pre>
          <div className="border-t border-line px-4 py-3">
            <p className="flex items-center gap-2 text-[13px] font-medium text-bad">
              <LockOpen className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              {b.before.rows} {DONE[b.op][b.before.rows === 1 ? 0 : 1]}
            </p>
            {b.before.row && <RowFields fields={fieldsOf(b, f.columns)} hot={f.columns} className="mt-2.5" />}
          </div>
          {b.after && (
            <p className="flex items-start gap-2 border-t border-line px-4 py-3 text-[13px] text-fg-muted">
              <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-ok" aria-hidden="true" />
              <span className="wrap-anywhere min-w-0">
                <span className="font-medium text-ok">With the fix:</span> {answerAfter(f)}
              </span>
            </p>
          )}
        </div>
      )}
    </li>
  );
}

export function RowFields({ fields, hot, className }: { fields: [string, unknown][]; hot: string[]; className?: string }) {
  return (
    <dl className={cn("grid grid-cols-[auto_minmax(0,1fr)] gap-x-5 gap-y-1 font-mono-code text-xs leading-5", className)}>
      {fields.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="max-w-[12rem] truncate text-fg-subtle">{k}</dt>
          <dd className={cn("truncate", hot.includes(k) ? "text-fg" : "text-fg-muted")}>{typeof v === "string" ? v : JSON.stringify(v)}</dd>
        </div>
      ))}
    </dl>
  );
}
