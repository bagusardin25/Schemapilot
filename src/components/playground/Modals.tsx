"use client";

import React, { useRef, useState } from "react";
import { AlertTriangle, GitPullRequest, KeyRound, Loader2, ShieldCheck } from "lucide-react";
import { PRESET_SCENARIOS } from "@/lib/presets";
import type { PrDiffResult } from "@/server/github";
import { Modal, ModalCloseButton } from "@/components/ui/Modal";
import { cn } from "@/lib/utils";

const LABEL_CLASS =
  "block text-[13px] font-medium text-fg";

// 16px on phones stops iOS from zooming the page when the field takes focus.
const INPUT_CLASS = "field mt-1.5 min-h-11 px-3.5 py-2.5 font-mono-code text-base sm:text-sm";

export function GitHubPrModal({
  open,
  onClose,
  onImported,
}: {
  open: boolean;
  onClose: () => void;
  onImported: (result: PrDiffResult) => void;
}) {
  const [url, setUrl] = useState(PRESET_SCENARIOS[0].livePrUrl);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Bumped on every submit and on dismiss, so a fetch the user walked away from is dropped.
  const requestRef = useRef(0);

  function handleClose() {
    requestRef.current += 1;
    setLoading(false);
    setError(null);
    onClose();
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const requestId = ++requestRef.current;
    setLoading(true);
    setError(null);
    let message: string | null = null;
    let result: PrDiffResult | null = null;
    try {
      const res = await fetch("/api/github/pr-diff", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prUrl: url.trim() }),
      });
      const body = await res.json().catch(() => null);
      if (res.ok && body) result = body as PrDiffResult;
      else message = body?.error?.message ?? `Import failed (HTTP ${res.status}).`;
    } catch {
      message = "Could not reach the SchemaPilot server.";
    }
    if (requestRef.current !== requestId) return;
    setLoading(false);
    if (!result) {
      setError(message);
      return;
    }
    onImported(result);
    onClose();
  }

  return (
    <Modal
      open={open}
      onClose={handleClose}
      labelledBy="pr-dialog-title"
      describedBy="pr-dialog-desc"
      className="max-w-lg"
    >
      <div className="p-5 sm:p-6">
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 items-start gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-line bg-surface-2 text-fg-muted">
              <GitPullRequest className="h-4 w-4" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <h2 id="pr-dialog-title" className="text-base font-medium text-fg">
                Import a pull request
              </h2>
              <p id="pr-dialog-desc" className="mt-1 text-[13px] leading-relaxed text-fg-muted">
                Reads the .sql migrations from a public GitHub pull request, including Prisma and
                Drizzle output, and rebuilds the schema they apply to.
              </p>
            </div>
          </div>
          <ModalCloseButton onClose={handleClose} />
        </div>

        <form onSubmit={handleSubmit} className="mt-5 space-y-4">
          <div>
            <label htmlFor="pr-url" className={LABEL_CLASS}>
              Pull request URL
            </label>
            <input
              id="pr-url"
              type="url"
              inputMode="url"
              required
              data-autofocus
              autoComplete="off"
              spellCheck={false}
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://github.com/org/repo/pull/123"
              className={INPUT_CLASS}
            />
          </div>

          {error && (
            <p role="alert" className="tinted tone-bad flex items-start gap-2 rounded-lg p-3 text-xs leading-relaxed text-fg">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-bad" aria-hidden="true" />
              <span className="wrap-anywhere">{error}</span>
            </p>
          )}

          <div>
            <p className="text-xs text-fg-subtle">Or try an open pull request from the demo repository.</p>
            <div className="mt-2 flex flex-wrap gap-2">
              {PRESET_SCENARIOS.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  aria-pressed={url === p.livePrUrl}
                  onClick={() => setUrl(p.livePrUrl)}
                  className={cn(
                    "min-h-9 rounded-lg border px-2.5 py-1.5 text-xs transition-colors",
                    url === p.livePrUrl
                      ? "border-fg/25 bg-fg/[0.07] text-fg"
                      : "border-line text-fg-muted hover:border-line-strong hover:text-fg"
                  )}
                >
                  {p.shortTitle}
                </button>
              ))}
            </div>
          </div>

          <div className="flex flex-col-reverse gap-2.5 pt-2 sm:flex-row sm:justify-end">
            <button
              type="button"
              onClick={handleClose}
              className="btn-secondary min-h-11 px-4 py-2 text-sm"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={loading}
              className="primary-cta inline-flex min-h-11 items-center justify-center gap-2 px-5 py-2 text-sm disabled:opacity-60"
            >
              {loading && (
                <Loader2
                  className="h-4 w-4 animate-spin motion-reduce:animate-none"
                  aria-hidden="true"
                />
              )}
              <span>{loading ? "Fetching the diff…" : "Import into the sandbox"}</span>
            </button>
          </div>
        </form>
      </div>
    </Modal>
  );
}

export type ByokProvider = "gemini" | "openai" | "anthropic" | "deepseek";

// Same shapes the server accepts (src/server/llm/providers.ts › detectByokProvider). OpenAI and
// DeepSeek keys both start with "sk-", so the chosen provider travels with the key.
const SK_KEY = /^sk-(?!ant-)[0-9A-Za-z_\-]{20,240}$/;
const PROVIDERS: readonly { id: ByokProvider; label: string; placeholder: string; pattern: RegExp; hint: string }[] = [
  {
    id: "gemini",
    label: "Gemini",
    placeholder: "AIzaSy... or AQ....",
    // Same shapes the server accepts: the classic "AIza…" key and the newer "AQ.…" key.
    pattern: /^(?:AIza[0-9A-Za-z_\-]{30,120}|AQ\.[0-9A-Za-z_\-]{20,200})$/,
    hint: "A Gemini key starts with “AIza” or “AQ.”.",
  },
  { id: "openai", label: "OpenAI", placeholder: "sk-...", pattern: SK_KEY, hint: "An OpenAI key starts with “sk-”." },
  {
    id: "anthropic",
    label: "Anthropic",
    placeholder: "sk-ant-...",
    pattern: /^sk-ant-[0-9A-Za-z_\-]{20,240}$/,
    hint: "An Anthropic key starts with “sk-ant-”.",
  },
  { id: "deepseek", label: "DeepSeek", placeholder: "sk-...", pattern: SK_KEY, hint: "A DeepSeek key starts with “sk-”." },
];

export function ByokModal({
  open,
  onClose,
  provider,
  apiKey,
  onSave,
}: {
  open: boolean;
  onClose: () => void;
  provider: ByokProvider;
  apiKey: string;
  onSave: (provider: ByokProvider, key: string) => void;
}) {
  const [selectedProvider, setSelectedProvider] = useState<ByokProvider>(provider);
  const [draftKey, setDraftKey] = useState(apiKey);

  const activeProvider = PROVIDERS.find((p) => p.id === selectedProvider) ?? PROVIDERS[0];
  const trimmed = draftKey.trim();
  const formatOk = !trimmed || activeProvider.pattern.test(trimmed);

  function handleClose() {
    setSelectedProvider(provider);
    setDraftKey(apiKey);
    onClose();
  }

  function handleSave(e: React.FormEvent) {
    e.preventDefault();
    if (!formatOk) return;
    onSave(selectedProvider, trimmed);
    onClose();
  }

  return (
    <Modal
      open={open}
      onClose={handleClose}
      labelledBy="byok-dialog-title"
      describedBy="byok-dialog-desc"
      className="max-w-md"
    >
      <div className="p-5 sm:p-6">
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 items-start gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-line bg-surface-2 text-fg-muted">
              <KeyRound className="h-4 w-4" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <h2 id="byok-dialog-title" className="text-base font-medium text-fg">
                Use your own key
              </h2>
              <p id="byok-dialog-desc" className="mt-1 text-[13px] leading-relaxed text-fg-muted">
                Optional. The guest sandbox is free; your own model key raises the hourly audit limit.
              </p>
            </div>
          </div>
          <ModalCloseButton onClose={handleClose} />
        </div>

        <form onSubmit={handleSave} className="mt-5 space-y-4">
          <fieldset>
            <legend className={LABEL_CLASS}>Provider</legend>
            <div className="mt-1.5 grid grid-cols-2 gap-2">
              {PROVIDERS.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  aria-pressed={selectedProvider === p.id}
                  onClick={() => setSelectedProvider(p.id)}
                  className={cn(
                    "min-h-11 rounded-lg border px-3 py-2.5 text-[13px] font-medium transition-colors",
                    selectedProvider === p.id
                      ? "border-fg/25 bg-fg/[0.07] text-fg"
                      : "border-line text-fg-muted hover:border-line-strong hover:text-fg"
                  )}
                >
                  {p.label}
                </button>
              ))}
            </div>
          </fieldset>

          <div>
            <label htmlFor="byok-key" className={LABEL_CLASS}>
              API key
            </label>
            <input
              id="byok-key"
              type="password"
              data-autofocus
              autoComplete="off"
              spellCheck={false}
              value={draftKey}
              onChange={(e) => setDraftKey(e.target.value)}
              placeholder={activeProvider.placeholder}
              aria-describedby="byok-key-note"
              aria-invalid={!formatOk}
              className={INPUT_CLASS}
            />
            {!formatOk && <p className="mt-1.5 text-xs text-bad">{activeProvider.hint}</p>}
          </div>

          <div
            id="byok-key-note"
            className="flex items-start gap-2 rounded-lg border border-line bg-surface-2 p-3 text-xs leading-relaxed text-fg-muted"
          >
            <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-ok" aria-hidden="true" />
            <span>
              Held in this page&apos;s memory only and sent in the{" "}
              <code className="font-mono-code text-fg">x-byok-key</code> request header of each
              audit. Never logged or stored on disk.
            </span>
          </div>

          <div className="flex flex-col-reverse gap-2.5 pt-1 sm:flex-row sm:justify-end">
            <button
              type="button"
              onClick={() => {
                setDraftKey("");
                onSave(selectedProvider, "");
                onClose();
              }}
              className="btn-secondary min-h-11 px-4 py-2 text-sm"
            >
              Clear key
            </button>
            <button type="submit" disabled={!formatOk} className="primary-cta min-h-11 px-5 py-2 text-sm disabled:opacity-60">
              Save for this session
            </button>
          </div>
        </form>
      </div>
    </Modal>
  );
}
