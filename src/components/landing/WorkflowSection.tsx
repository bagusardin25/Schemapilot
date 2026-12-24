"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check, Copy } from "lucide-react";
import { copyText } from "@/lib/utils";
import { TabList, tabPanelProps } from "@/components/ui/Tabs";
import { ScrollReveal, StreamingCode } from "./ScrollPrimitives";

type SampleId = "terminal" | "http" | "answer";

const SAMPLES: Record<SampleId, { label: string; file: string; note: string; code: string }> = {
  terminal: {
    label: "Terminal",
    file: "scripts/access-check.mts",
    note: "Exits with 1 when a stranger gets in, so a CI job fails before the migration is merged.",
    code: `# from a clone of this repository
npm run check:access -- --dir ../my-app/supabase/migrations

# any public project, with the fix as a migration
npm run check:access -- \\
  --repo https://github.com/owner/repo \\
  --signup open \\
  --out-sql fix.sql \\
  --out-rollback rollback.sql`,
  },
  http: {
    label: "HTTP",
    file: "POST /api/checks",
    note: "Send a repo, a sample or the SQL itself. Closing the connection stops the check.",
    code: `curl -N "$SITE/api/checks" \\
  -H "Content-Type: application/json" \\
  -d '{
    "repo": "https://github.com/owner/repo",
    "signup": "open"
  }'`,
  },
  answer: {
    label: "Answer",
    file: "text/event-stream",
    note: "Every step arrives as it happens. The last event carries the whole report; the server keeps no copy.",
    code: `data: {"type":"stage","stage":"break_in"}
data: {"type":"note","agent":"Intruder","message":"Tried 80 requests as
       five different people; 18 got through as a visitor or a stranger."}

data: {"type":"gates","iteration":1,"gates":[
       {"gate":"closed","passed":true, … },
       {"gate":"still_works","passed":true, … },
       {"gate":"safe_to_ship","passed":true, … }]}

data: {"type":"done","report":{"status":"fixed","migration":"…",
       "rollback":"…","findings":[ … ],"tables":[ … ]}}`,
  },
};

const TABS = (Object.keys(SAMPLES) as SampleId[]).map((id) => ({ id, label: SAMPLES[id].label }));

/** Dims shell comments and SSE field names so the payload reads first. */
function renderLine(line: string): ReactNode {
  if (line.trimStart().startsWith("#")) return <span className="text-fg-subtle">{line}</span>;
  return line.startsWith("data:") ? (
    <>
      <span className="text-fg-subtle">data:</span>
      {line.slice(5)}
    </>
  ) : (
    line
  );
}

export function WorkflowSection() {
  const [sample, setSample] = useState<SampleId>("terminal");
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const active = SAMPLES[sample];

  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  async function copy() {
    if (!(await copyText(active.code))) return;
    setCopied(true);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 1800);
  }

  return (
    <section id="api" aria-labelledby="api-heading" className="relative scroll-mt-16 py-24 sm:py-28">
      <div className="relative mx-auto grid max-w-7xl grid-cols-1 items-start gap-12 px-4 sm:px-6 lg:grid-cols-12 lg:px-8">
        <ScrollReveal className="min-w-0 lg:col-span-5">
          <h2 id="api-heading" className="display-serif text-[clamp(2.1rem,3.6vw,3rem)]">
            Before every deploy, not once a year.
          </h2>
          <p className="mt-5 max-w-md text-base leading-relaxed text-fg-muted">
            Rules break when tables are added, and tables are added every week. The same check runs from a terminal, a CI job or a script.
          </p>
        </ScrollReveal>

        <ScrollReveal delay={0.1} className="min-w-0 lg:col-span-7">
          <div className="window">
            <div className="window-bar justify-between py-1.5">
              <TabList idBase="workflow" label="Ways to run the check" tabs={TABS} value={sample} onChange={setSample} className="min-w-0 flex-nowrap overflow-x-auto [scrollbar-width:none] [&>button]:shrink-0" />
              <button type="button" onClick={copy} className="icon-btn h-8 w-8" aria-label={copied ? "Copied" : `Copy the ${active.label} example`}>
                {copied ? <Check className="h-3.5 w-3.5 text-ok" aria-hidden="true" /> : <Copy className="h-3.5 w-3.5" aria-hidden="true" />}
              </button>
            </div>
            <div {...tabPanelProps("workflow", sample)}>
              <div className="border-b border-line px-4 py-2.5">
                <span className="truncate font-mono-code text-xs text-fg-muted">{active.file}</span>
                <span className="sr-only" role="status">
                  {copied ? "Copied to clipboard" : ""}
                </span>
              </div>
              <StreamingCode code={active.code} triggerKey={sample} renderLine={renderLine} lineDelayMs={44} ariaLabel={`${active.label} example`} className="min-h-[19rem] overflow-x-auto px-4 py-4 font-mono-code text-[12.5px] leading-[1.75] text-fg" />
              <p className="border-t border-line bg-sunken px-4 py-3 text-[13px] leading-relaxed text-fg-muted">{active.note}</p>
            </div>
          </div>
        </ScrollReveal>
      </div>
    </section>
  );
}
