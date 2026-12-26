import { findingDomId, type CheckReport, type FunctionReport } from "@/lib/checks";
import { AccessCell } from "./AccessCell";

const RANK: Record<FunctionReport["verdict"], number> = { bad: 0, ask: 1, untried: 2, fine: 3 };
const SHOWN = 6;

/** What happened when strangers called the functions that skip the rules, worst first. */
export function FunctionList({ report }: { report: CheckReport }) {
  const all = [...(report.functions ?? [])].sort((a, b) => RANK[a.verdict] - RANK[b.verdict] || a.fn.localeCompare(b.fn));
  if (!all.length) return null;
  const telling = all.filter((f) => f.verdict === "bad" || f.verdict === "ask");
  const shown = all.slice(0, Math.max(SHOWN, telling.length));
  const rest = all.slice(shown.length);
  const untried = rest.filter((f) => f.verdict === "untried").length;

  return (
    <div className="mt-10">
      <h3 className="text-[15px] font-medium text-fg">Functions that skip the rules</h3>
      <p className="mt-2 max-w-2xl text-sm leading-relaxed text-fg-muted">
        They run with their creator&apos;s rights and can be called over the API, so the rules above do not apply to them. A visitor and Sam called each one with what a stranger can know about Alice.
      </p>
      <ul className="mt-4 divide-y divide-line rounded-xl border border-line bg-surface">
        {shown.map((f) => (
          <FunctionRow key={f.fn} fn={f} report={report} />
        ))}
      </ul>
      {rest.length > 0 && (
        <p className="mt-3 text-[13px] leading-relaxed text-fg-subtle">
          {rest.length - untried > 0 && `${rest.length - untried} more gave strangers nothing.`}
          {untried > 0 && ` ${untried} more could not be tried here.`}
        </p>
      )}
    </div>
  );
}

/** `link`: the finding is on the same page. */
export function FunctionRow({ fn: f, report, link = true }: { fn: FunctionReport; report: CheckReport; link?: boolean }) {
  const mine = report.findings.filter((x) => x.table === f.fn);
  const proven = mine.find((x) => x.sure);
  const fixed = mine.length > 0 && mine.every((x) => x.fixed);
  const cell =
    f.verdict === "bad"
      ? ({ label: f.callers === "anyone" ? "Works for anyone" : "Works for any user", verdict: "bad" } as const)
      : f.verdict === "ask"
        ? ({ label: "On purpose?", verdict: "ask" } as const)
        : ({ label: f.verdict === "untried" ? "Not tried" : "Gave nothing away", verdict: "fine" } as const);
  return (
    <li className="flex flex-wrap items-center gap-x-6 gap-y-1.5 px-4 py-3">
      <span className="wrap-anywhere min-w-0 flex-1 basis-56 font-mono-code text-[13px] leading-6 text-fg">
        {proven && link ? (
          <a href={`#${findingDomId(proven.id)}`} className="link-quiet rounded-sm">
            {f.fn}
          </a>
        ) : (
          f.fn
        )}
        {f.note && <span className="block font-sans text-xs leading-snug text-fg-subtle">{f.note}</span>}
      </span>
      <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <AccessCell cell={cell} />
        {fixed && <AccessCell cell={{ label: "Closed by the fix", verdict: "fine" }} closed />}
      </span>
    </li>
  );
}
