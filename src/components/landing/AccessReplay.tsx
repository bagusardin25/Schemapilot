"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ArrowRight, Check, LockOpen, Pause, Play, RotateCcw } from "lucide-react";
import { AccessCell } from "@/components/check/AccessCell";
import { ACTOR_LABEL, RowFields } from "@/components/check/BreakInCard";
import { highlightLine } from "@/components/ui/highlight";
import { OP_LABEL, cellOf, sortTables, type CheckReport } from "@/lib/checks";
import type { Op } from "@/server/access/types";
import { cn } from "@/lib/utils";

/**
 * The hero's preview: a recorded check of the clinic example, played back. Every cell, row and
 * verdict comes from that recording; the component only decides how much of it is visible yet. It
 * plays once when it scrolls into view and shows the end state right away without motion.
 */

const OPS: Op[] = ["read", "change", "delete", "add"];
/** Phones get the two columns that tell the story; the report has all four. */
const narrow = (op: Op) => (op === "delete" || op === "add" ? "hidden sm:table-cell" : "");
const GATES = { closed: "Doors shut", still_works: "App still works", safe_to_ship: "Safe to ship" } as const;

export function AccessReplay({ report }: { report: CheckReport }) {
  const tables = sortTables(report);
  const flagged = tables.filter((t) => report.findings.some((f) => f.sure && f.table === t.table));
  const proven = report.findings.filter((f) => f.sure);
  const star = proven.find((f) => f.breakIn?.before.row);

  // The playback: rebuild, move in, one tick per table, look at the damage, write the fix,
  // one tick per repaired table, one per gate.
  const REVEAL = 2;
  const FOUND = REVEAL + tables.length;
  const REPAIR = FOUND + 1;
  const HEAL = REPAIR + 1;
  const GATE = HEAL + flagged.length;
  const END = GATE + report.gates.length;

  const rootRef = useRef<HTMLDivElement>(null);
  const [tick, setTick] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [pinned, setPinned] = useState<"before" | "after" | null>(null);

  useEffect(() => {
    const node = rootRef.current;
    if (!node) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      const settle = setTimeout(() => setTick(END), 0);
      return () => clearTimeout(settle);
    }
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry.isIntersecting) return;
        observer.disconnect();
        setPlaying(true);
      },
      { threshold: 0.3 }
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [END]);

  useEffect(() => {
    if (!playing) return;
    const wait = tick >= END ? 0 : tick < REVEAL ? 850 : tick < FOUND ? 420 : tick === FOUND ? 2600 : tick === REPAIR ? 1200 : tick < GATE ? 700 : 520;
    const timer = setTimeout(() => (tick >= END ? setPlaying(false) : setTick(tick + 1)), wait);
    return () => clearTimeout(timer);
  }, [playing, tick, REVEAL, FOUND, REPAIR, GATE, END]);

  const done = tick >= END;
  const view = done ? (pinned ?? "after") : null;
  const status = done ? `${proven.length} ways in, all closed` : tick === 0 ? "Rebuilding the database" : tick === 1 ? "Alice and Sam move in" : tick < FOUND ? "Trying every door" : tick === FOUND ? `${proven.length} ways in` : tick === REPAIR ? "Writing the rules" : tick < GATE ? "Closing the doors" : "Trying everything again";
  const breached = tick >= REVEAL + 1;
  const healed = view ? view === "after" : tick > HEAL;

  const replay = () => {
    setPinned(null);
    setTick(0);
    setPlaying(true);
  };

  return (
    <div ref={rootRef} className="window text-left">
      <p className="sr-only">
        Playback of a recorded check of the example {report.title}. {proven.map((f) => f.title).join(" ")} After the fix all of these requests are refused and the app still works.
      </p>

      <div className="window-bar justify-between">
        <div className="flex min-w-0 items-center gap-2.5">
          <span aria-hidden="true" className={cn("dot", done ? "tone-ok" : tick >= FOUND ? "tone-bad" : "tone-accent", playing && !done && "dot-live")} />
          <span className="truncate text-[13px] font-medium text-fg">{report.title}</span>
          <span className="hidden text-xs text-fg-subtle sm:inline">Recorded run of an example</span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {!done && (
            <button type="button" onClick={() => setPlaying(!playing)} className="icon-btn h-8 w-8" aria-label={playing ? "Pause the playback" : "Resume the playback"}>
              {playing ? <Pause className="h-3.5 w-3.5" aria-hidden="true" /> : <Play className="h-3.5 w-3.5" aria-hidden="true" />}
            </button>
          )}
          <button type="button" onClick={replay} className="icon-btn h-8 w-8" aria-label="Play it again">
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
        {/* What the stranger sees */}
        <div className="flex min-w-0 flex-col border-b border-line lg:border-b-0 lg:border-r">
          <div className="flex min-h-12 items-center border-b border-line px-4 text-[13px] text-fg-muted">{star?.breakIn ? ACTOR_LABEL[star.breakIn.actor] : "A stranger"}</div>
          <div aria-hidden="true" className="min-h-[13.5rem] flex-1 px-4 py-4">
            {star?.breakIn && (
              <>
                <p className={cn("wrap-anywhere font-mono-code text-[12.5px] leading-6 transition-opacity duration-300", tick >= REVEAL ? "opacity-100" : "opacity-0")}>{highlightLine(star.breakIn.sql.replace(/ where .*/, ""))}</p>
                {healed ? (
                  <p key="shut" className="feed-in mt-4 flex items-center gap-2 text-sm font-medium text-ok">
                    <Check className="h-3.5 w-3.5" /> 0 rows came back
                  </p>
                ) : (
                  breached && (
                    <div key="open" className="feed-in mt-4">
                      <p className="flex items-center gap-2 text-sm font-medium text-bad">
                        <LockOpen className="h-3.5 w-3.5" /> Alice&apos;s row came back
                      </p>
                      <RowFields fields={star.columns.map((c) => [c, star.breakIn!.before.row![c]])} hot={star.columns} className="mt-3 text-[12.5px] leading-6" />
                    </div>
                  )
                )}
              </>
            )}
          </div>
        </div>

        {/* Who can do what */}
        <div className="min-w-0">
          <div className="flex min-h-12 items-center justify-between gap-3 border-b border-line px-4">
            <span className="text-[13px] text-fg-muted">Who can do what</span>
            <div className={cn("flex gap-1 transition-opacity duration-300", done ? "opacity-100" : "opacity-0")} inert={!done} role="group" aria-label="Show the table before or after the fix">
              {(["before", "after"] as const).map((v) => (
                <button
                  key={v}
                  type="button"
                  aria-pressed={view === v}
                  onClick={() => setPinned(v)}
                  className={cn("min-h-8 rounded-md px-2.5 text-xs font-medium capitalize transition-colors", view === v ? "bg-fg/[0.08] text-fg" : "text-fg-subtle hover:text-fg")}
                >
                  {v}
                </button>
              ))}
            </div>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full table-fixed sm:min-w-[34rem] border-collapse text-left">
              <caption className="sr-only">Access to each table, {healed ? "after" : "before"} the fix</caption>
              <thead>
                <tr className="border-b border-line text-xs text-fg-subtle">
                  <th scope="col" className="w-[42%] px-4 py-2.5 font-normal sm:w-[28%]">Table</th>
                  {OPS.map((op) => (
                    <th key={op} scope="col" className={cn("px-2 py-2.5 font-normal", narrow(op))}>{OP_LABEL[op]}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {tables.map((t, i) => {
                  const shown = tick > REVEAL + i;
                  const fixedAt = flagged.indexOf(t);
                  const after = view ? view === "after" : fixedAt >= 0 && tick > HEAL + fixedAt;
                  return (
                    <tr key={t.table} className="border-b border-line last:border-b-0">
                      <th scope="row" className="truncate px-4 font-mono-code text-[12.5px] font-normal text-fg">{t.table}</th>
                      {OPS.map((op) => {
                        const before = cellOf(t, op, "before", report.findings);
                        return (
                          <td key={op} className={cn("h-11 px-2", narrow(op))}>
                            {shown ? (
                              <span key={after ? "a" : "b"} className="feed-in inline-block">
                                <AccessCell cell={after ? cellOf(t, op, "after", report.findings) : before} closed={after && before?.verdict === "bad"} />
                              </span>
                            ) : (
                              <span aria-hidden="true" className="block h-1 w-8 rounded-full bg-line" />
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {/* Three gates */}
      <ul aria-hidden="true" className="grid grid-cols-1 divide-y divide-line border-t border-line sm:grid-cols-3 sm:divide-x sm:divide-y-0">
        {report.gates.map((g, i) => {
          const passed = tick > GATE + i;
          return (
            <li key={g.gate} className="flex items-center justify-between gap-3 px-4 py-3 text-[13px]">
              <span className={cn("transition-colors duration-300", passed ? "text-fg" : "text-fg-faint")}>{GATES[g.gate]}</span>
              <span className={cn("inline-flex items-center gap-1 font-medium transition-colors duration-300", passed ? "text-ok" : "text-fg-faint")}>
                {passed && <Check className="h-3 w-3" />}
                {passed ? "Pass" : "Waiting"}
              </span>
            </li>
          );
        })}
      </ul>

      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-t border-line bg-sunken px-4 py-3">
        <p className={cn("text-[13px] font-medium", done ? "text-ok" : tick === FOUND ? "text-bad" : "text-fg")}>{status}</p>
        <Link href={`/reports/${report.id}`} className="group inline-flex items-center gap-1.5 rounded text-[13px] font-medium text-fg">
          <span className="link-quiet">Open the full report</span>
          <ArrowRight className="h-3.5 w-3.5 text-fg-subtle transition-transform duration-200 group-hover:translate-x-0.5" aria-hidden="true" />
        </Link>
      </div>
    </div>
  );
}
