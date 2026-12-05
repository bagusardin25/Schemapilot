"use client";

import React, { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ArrowRight, Check, Copy } from "lucide-react";
import { PRESET_SCENARIOS } from "@/lib/presets";
import { cn, copyText } from "@/lib/utils";
import { TabList, tabPanelProps } from "@/components/ui/Tabs";
import { CrosshairRow, ScrollReveal, StreamingCode } from "./ScrollPrimitives";

/**
 * The HTTP side of the product. The three samples mirror src/app/api: the stream form of
 * POST /api/audits, the events it emits (values from the recorded flash-sale run) and the
 * pull-request importer.
 */

const REPORT = PRESET_SCENARIOS[0].report;
const SUMMARY = REPORT.summary;
const SCAN = REPORT.traceLogs.find((e) => e.tool === "ast_lock_scan" && e.status === "rejected");

type SampleId = "request" | "stream" | "import";

const SAMPLES: Record<SampleId, { label: string; file: string; note: string; code: string }> = {
  request: {
    label: "Request",
    file: "POST /api/audits",
    note: "Three SQL documents, up to 50 KB each. The response is the audit itself.",
    code: `# audit.json
{
  "schemaSql":    "CREATE TABLE orders (…);",
  "migrationSql": "CREATE INDEX … ON orders (status, created_at);",
  "workloadSql":  "SELECT … FROM orders WHERE status = 'pending_payment';"
}

# Stream form: the response is the audit
curl -N "$SCHEMAPILOT_URL/api/audits" \\
  -H "Accept: text/event-stream" \\
  -H "Content-Type: application/json" \\
  --data @audit.json`,
  },
  stream: {
    label: "Event stream",
    file: "text/event-stream",
    note: "Abridged from the recorded flash-sale run. Every frame carries its sequence number as the SSE id.",
    code: `event: accepted
data: {"auditId":"…","statusUrl":"/api/audits/…","reportUrl":"/reports/…"}

data: {"type":"stage_changed","stage":"lock_audit"}
data: {"type":"tool_executed","tool":"ast_lock_scan","ok":false,
       "summary":"${SCAN?.message.split(":")[0] ?? "3 lock findings (3 blocking)"}"}

data: {"type":"gate_verdict","gate":"lock_safety","passed":true}
data: {"type":"gate_verdict","gate":"semantic_equivalence","passed":true}
data: {"type":"gate_verdict","gate":"workload_benchmark","passed":true}

data: {"type":"audit_completed","status":"${REPORT.status ?? "verified"}",
       "summary":{"speedupMultiplier":${SUMMARY.speedupMultiplier},"writeOverheadPct":${SUMMARY.writeOverheadPct}},
       "report":{ … }}`,
  },
  import: {
    label: "Import a PR",
    file: "POST /api/github/pr-diff",
    note: "Returns the pull request's SQL split into schemaSql, migrationSql and workloadSql, ready to audit.",
    code: `curl "$SCHEMAPILOT_URL/api/github/pr-diff" \\
  -H "Content-Type: application/json" \\
  -d '{"prUrl": "https://github.com/<owner>/<repo>/pull/<number>"}'`,
  },
};

const TABS = (Object.keys(SAMPLES) as SampleId[]).map((id) => ({ id, label: SAMPLES[id].label }));

const STEPS = [
  {
    title: "Send the SQL",
    body: "Schema DDL, the proposed migration and the workload queries: pasted into the playground, posted as JSON, or imported from a public pull request.",
  },
  {
    title: "Watch it verify",
    body: "Each tool call, gate verdict and self-correction arrives as a server-sent event, from accepted to audit_completed. Closing the connection cancels the run.",
  },
  {
    title: "Keep the receipt",
    body: "The final event carries the full report: the patch, the EXPLAIN trees and every hash. A long-lived host also keeps it at /reports/[id]; on serverless hosts that link opens only in the browser that ran the audit.",
  },
];

/** Dims shell comments and SSE field names so the payload reads first. */
function renderLine(line: string): React.ReactNode {
  if (line.trimStart().startsWith("#")) return <span className="text-fg-subtle">{line}</span>;
  const field = /^(event|data|id):/.exec(line);
  if (field) {
    return (
      <>
        <span className="text-fg-subtle">{field[0]}</span>
        {line.slice(field[0].length)}
      </>
    );
  }
  return line;
}

export function WorkflowSection() {
  const [sample, setSample] = useState<SampleId>("request");
  const [copied, setCopied] = useState(false);
  const resetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const active = SAMPLES[sample];

  useEffect(() => () => {
    if (resetTimer.current) clearTimeout(resetTimer.current);
  }, []);

  async function handleCopy() {
    const ok = await copyText(active.code);
    if (!ok) return;
    setCopied(true);
    if (resetTimer.current) clearTimeout(resetTimer.current);
    resetTimer.current = setTimeout(() => setCopied(false), 1800);
  }

  return (
    <section id="api" className="band relative scroll-mt-16 py-24 sm:py-28">
      <div aria-hidden="true" className="blueprint-grid-right" />
      <CrosshairRow position="top" />
      <CrosshairRow position="bottom" />

      <div className="relative mx-auto grid max-w-7xl grid-cols-1 items-start gap-14 px-4 sm:px-6 lg:grid-cols-12 lg:gap-12 lg:px-8">
        <ScrollReveal className="min-w-0 lg:col-span-5">
          <p className="eyebrow text-fg-subtle">Workflow</p>
          <h2 className="display-serif mt-5 text-[clamp(2.1rem,3.6vw,3rem)]">
            One request in. <br className="hidden sm:inline" />A stream of proof out.
          </h2>
          <p className="mt-5 text-base leading-relaxed text-fg-muted">
            Everything the sandbox does is plain HTTP, so the same audit runs from the
            playground, a script or a CI job.
          </p>

          <ol className="mt-9 border-t border-line">
            {STEPS.map((step, i) => (
              <li key={step.title} className="border-b border-line py-5">
                <ScrollReveal delay={0.07 * (i + 1)} y={10} className="flex gap-4">
                  <span className="w-5 shrink-0 pt-0.5 font-mono-code text-xs text-fg-subtle">
                    0{i + 1}
                  </span>
                  <div className="min-w-0">
                    <h3 className="text-[15px] font-medium text-fg">{step.title}</h3>
                    <p className="mt-1.5 text-sm leading-relaxed text-fg-muted">{step.body}</p>
                  </div>
                </ScrollReveal>
              </li>
            ))}
          </ol>

          <Link
            href="/playground"
            className="group mt-7 inline-flex min-h-9 items-center gap-1.5 rounded text-sm font-medium text-fg"
          >
            <span className="link-quiet">Try it in the playground</span>
            <ArrowRight
              className="h-3.5 w-3.5 text-fg-subtle transition-transform duration-200 group-hover:translate-x-0.5"
              aria-hidden="true"
            />
          </Link>
        </ScrollReveal>

        <ScrollReveal delay={0.1} className="min-w-0 lg:col-span-7">
          <div className="window">
            <div className="window-bar justify-between py-1.5">
              <TabList
                idBase="workflow"
                label="API samples"
                tabs={TABS}
                value={sample}
                onChange={setSample}
                className="min-w-0 flex-nowrap overflow-x-auto [scrollbar-width:none] [&>button]:shrink-0 [&>button]:whitespace-nowrap [&>button]:px-2.5 sm:[&>button]:px-3"
              />
              <button
                type="button"
                onClick={handleCopy}
                className="icon-btn h-8 w-8"
                aria-label={copied ? "Copied" : `Copy the ${active.label.toLowerCase()} sample`}
              >
                {copied ? (
                  <Check className="h-3.5 w-3.5 text-ok" aria-hidden="true" />
                ) : (
                  <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                )}
              </button>
            </div>

            <div {...tabPanelProps("workflow", sample)}>
              <div className="flex items-center justify-between gap-4 border-b border-line px-4 py-2.5">
                <span className="truncate font-mono-code text-xs text-fg-muted">{active.file}</span>
                <span className="sr-only" role="status">
                  {copied ? "Sample copied to clipboard" : ""}
                </span>
              </div>
              <StreamingCode
                code={active.code}
                triggerKey={sample}
                renderLine={renderLine}
                lineDelayMs={44}
                ariaLabel={`${active.label} sample`}
                className="min-h-[19.5rem] overflow-x-auto px-4 py-4 font-mono-code text-[12.5px] leading-[1.75] text-fg"
              />
              <p className={cn("border-t border-line bg-sunken px-4 py-3 text-[13px] leading-relaxed text-fg-muted")}>
                {active.note}
              </p>
            </div>
          </div>
        </ScrollReveal>
      </div>
    </section>
  );
}
