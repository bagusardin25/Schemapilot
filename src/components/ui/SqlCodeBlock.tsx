"use client";

import React, { useEffect, useRef, useState } from "react";
import { Copy, Check } from "lucide-react";
import { cn, copyText } from "@/lib/utils";

type CodeLanguage = "sql" | "ts";

const SQL_KEYWORDS = new Set([
  "SELECT", "FROM", "WHERE", "AND", "OR", "NOT", "IN", "IS", "NULL", "AS",
  "ORDER", "BY", "GROUP", "LIMIT", "DESC", "ASC", "INSERT", "INTO", "VALUES",
  "RETURNING", "UPDATE", "SET", "DELETE", "CREATE", "TABLE", "INDEX", "ALTER",
  "ADD", "COLUMN", "CONSTRAINT", "CHECK", "DROP", "IF", "EXISTS", "DEFAULT",
  "PRIMARY", "KEY", "REFERENCES", "BIGSERIAL", "BIGINT", "INTEGER", "TEXT",
  "NUMERIC", "BOOLEAN", "UUID", "JSONB", "TIMESTAMPTZ", "INTERVAL", "NOW",
  "BEGIN", "COMMIT", "RESET", "ANALYZE", "EXPLAIN", "USING", "CASE", "WHEN",
  "THEN", "ELSE", "END", "SUM", "COUNT", "AVG", "MAX", "MIN", "FALSE", "TRUE",
  "ON", "TYPE", "UNIQUE",
]);

const SAFE_TOKENS = new Set(["CONCURRENTLY", "VALID", "INCLUDE", "VALIDATE"]);
const DANGER_TOKENS = new Set(["EXCLUSIVE", "ACCESS", "DANGEROUS"]);

const TS_KEYWORDS = new Set([
  "import", "from", "export", "default", "const", "let", "var", "function",
  "async", "await", "return", "if", "else", "for", "of", "in", "while", "new",
  "type", "interface", "class", "extends", "throw", "try", "catch", "finally",
  "typeof", "as", "true", "false", "null", "undefined",
]);

const SPLITTERS: Record<CodeLanguage, RegExp> = {
  sql: /(\s+|'[^']*'|[,();=<>]+)/g,
  ts: /(\s+|'[^']*'|"[^"]*"|`[^`]*`|[,();=<>{}[\]:]+)/g,
};

const COMMENT_MARKER: Record<CodeLanguage, string> = { sql: "--", ts: "//" };
const STRING_QUOTES: Record<CodeLanguage, string> = { sql: "'", ts: "'\"`" };

/** Index where a line comment starts, ignoring markers inside string literals. */
function findCommentStart(line: string, marker: string): number {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (line.startsWith(marker, i)) return i;
  }
  return -1;
}

function tokenClass(tok: string, language: CodeLanguage): string {
  const first = tok[0];
  if (tok.length > 1 && STRING_QUOTES[language].includes(first) && tok.endsWith(first)) {
    return "text-amber-tint";
  }
  if (language === "sql") {
    const upper = tok.toUpperCase();
    if (SAFE_TOKENS.has(upper)) return "font-medium text-ok";
    if (DANGER_TOKENS.has(upper)) return "font-medium text-bad";
    if (SQL_KEYWORDS.has(upper)) return "font-medium text-violet";
  } else if (TS_KEYWORDS.has(tok)) {
    return "font-medium text-violet";
  }
  if (/^\d+(\.\d+)?$/.test(tok)) return "text-amber";
  return "text-fg/90";
}

/** One line of code as highlighted spans. Shared with the landing page's product previews. */
export function highlightLine(line: string, language: CodeLanguage = "sql"): React.ReactNode[] {
  const commentIdx = findCommentStart(line, COMMENT_MARKER[language]);
  const codePart = commentIdx >= 0 ? line.slice(0, commentIdx) : line;
  const commentPart = commentIdx >= 0 ? line.slice(commentIdx) : "";

  const tokens = codePart.split(SPLITTERS[language]).filter(Boolean);
  const nodes: React.ReactNode[] = tokens.map((tok, i) => (
    <span key={i} className={tokenClass(tok, language)}>
      {tok}
    </span>
  ));

  if (commentPart) {
    nodes.push(
      <span key="comment" className="italic text-fg-subtle">
        {commentPart}
      </span>
    );
  }
  return nodes;
}

const BADGE_TONES: Record<string, string> = {
  neutral: "tone-neutral",
  danger: "tone-bad",
  emerald: "tone-ok",
  amber: "tone-amber",
  purple: "tone-violet",
};

export function SqlCodeBlock({
  code,
  title,
  badge,
  badgeTone = "neutral",
  language = "sql",
  maxHeight = "max-h-[340px]",
  className,
}: {
  code: string;
  title?: string;
  badge?: string;
  badgeTone?: "neutral" | "danger" | "emerald" | "amber" | "purple";
  language?: CodeLanguage;
  maxHeight?: string;
  className?: string;
}) {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const resetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lines = code.trim().split("\n");

  useEffect(() => {
    return () => {
      if (resetTimer.current) clearTimeout(resetTimer.current);
    };
  }, []);

  async function handleCopy() {
    const ok = await copyText(code);
    setCopyState(ok ? "copied" : "failed");
    if (resetTimer.current) clearTimeout(resetTimer.current);
    resetTimer.current = setTimeout(() => setCopyState("idle"), 1800);
  }

  return (
    <div
      className={cn(
        "min-w-0 overflow-hidden rounded-lg border border-line bg-sunken",
        className
      )}
    >
      {(title || badge) && (
        <div className="flex items-center justify-between gap-3 border-b border-line bg-surface px-3.5 py-2">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
            {title && (
              <span className="wrap-anywhere text-xs font-medium text-fg">
                {title}
              </span>
            )}
            {badge && (
              <span
                className={cn(
                  "badge",
                  badgeTone !== "neutral" && "tinted",
                  BADGE_TONES[badgeTone]
                )}
              >
                {badge}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex min-h-8 shrink-0 items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-fg-muted transition-colors hover:bg-fg/[0.06] hover:text-fg"
          >
            {copyState === "copied" ? (
              <>
                <Check className="h-3.5 w-3.5 text-ok" aria-hidden="true" />
                <span>Copied</span>
              </>
            ) : (
              <>
                <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{copyState === "failed" ? "Copy failed" : "Copy"}</span>
              </>
            )}
            <span className="sr-only" role="status">
              {copyState === "copied" ? `${title ?? "Code"} copied to clipboard` : ""}
            </span>
          </button>
        </div>
      )}

      <div
        role="region"
        aria-label={title ?? "Code sample"}
        tabIndex={0}
        className={cn("overflow-auto p-3.5 font-mono-code text-[12.5px] leading-6", maxHeight)}
      >
        {lines.map((line, idx) => (
          <div key={idx} className="flex gap-3.5 rounded px-1 hover:bg-fg/[0.04]">
            <span
              aria-hidden="true"
              className="w-6 shrink-0 select-none text-right text-[11px] text-fg-faint"
            >
              {idx + 1}
            </span>
            <pre className="wrap-anywhere min-w-0 whitespace-pre-wrap">
              {highlightLine(line, language)}
            </pre>
          </div>
        ))}
      </div>
    </div>
  );
}
