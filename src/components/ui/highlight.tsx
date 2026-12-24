import type React from "react";

export type CodeLanguage = "sql" | "ts";

const SQL_KEYWORDS = new Set([
  "SELECT", "FROM", "WHERE", "AND", "OR", "NOT", "IN", "IS", "NULL", "AS",
  "ORDER", "BY", "GROUP", "LIMIT", "DESC", "ASC", "INSERT", "INTO", "VALUES",
  "RETURNING", "UPDATE", "SET", "DELETE", "CREATE", "TABLE", "INDEX", "ALTER",
  "ADD", "COLUMN", "CONSTRAINT", "CHECK", "DROP", "IF", "EXISTS", "DEFAULT",
  "PRIMARY", "KEY", "REFERENCES", "BIGSERIAL", "BIGINT", "INTEGER", "TEXT",
  "NUMERIC", "BOOLEAN", "UUID", "JSONB", "TIMESTAMPTZ", "INTERVAL", "NOW",
  "BEGIN", "COMMIT", "RESET", "ANALYZE", "EXPLAIN", "USING", "CASE", "WHEN",
  "THEN", "ELSE", "END", "SUM", "COUNT", "AVG", "MAX", "MIN", "FALSE", "TRUE",
  "ON", "TYPE", "UNIQUE", "POLICY", "GRANT", "REVOKE", "ENABLE", "DISABLE", "ROW",
  "LEVEL", "SECURITY", "FOR", "TO", "WITH", "VIEW", "FUNCTION", "TRIGGER", "SCHEMA",
  "REPLACE", "RETURNS", "LANGUAGE", "STABLE", "DEFINER", "EXECUTE", "USAGE", "ALL",
  "SETOF", "CASCADE",
]);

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
    if (SQL_KEYWORDS.has(upper)) return "font-medium text-violet";
  } else if (TS_KEYWORDS.has(tok)) {
    return "font-medium text-violet";
  }
  if (/^\d+(\.\d+)?$/.test(tok)) return "text-amber";
  return "text-fg/90";
}

/** One line of code as highlighted spans. Usable from server and client components. */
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
