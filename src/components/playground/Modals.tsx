"use client";

import React, { useRef, useState } from "react";
import { GitPullRequest, KeyRound, Loader2, ShieldCheck } from "lucide-react";
import { PRESET_SCENARIOS } from "@/lib/presets";
import { Modal, ModalCloseButton } from "@/components/ui/Modal";
import { cn } from "@/lib/utils";

const LABEL_CLASS =
  "block font-mono-code text-xs font-semibold uppercase tracking-wider text-fg-muted";

// 16px on phones stops iOS from zooming the page when the field takes focus.
const INPUT_CLASS = "field mt-1.5 min-h-11 px-3.5 py-2.5 font-mono-code text-base sm:text-sm";

export function GitHubPrModal({
  open,
  onClose,
  onImportPreset,
}: {
  open: boolean;
  onClose: () => void;
  onImportPreset: (presetId: string, prUrl: string) => void;
}) {
  const [url, setUrl] = useState(PRESET_SCENARIOS[0].samplePrUrl);
  const [loading, setLoading] = useState(false);
  // Bumped on every submit and on dismiss, so a fetch the user walked away from is dropped.
  const requestRef = useRef(0);

  function handleClose() {
    requestRef.current += 1;
    setLoading(false);
    onClose();
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const requestId = ++requestRef.current;
    setLoading(true);
    await new Promise((r) => setTimeout(r, 550));
    if (requestRef.current !== requestId) return;

    const lower = url.toLowerCase();
    const matched = lower.includes("209") || lower.includes("saas")
      ? "saas-analytics-bottleneck"
      : lower.includes("904") || lower.includes("ledger") || lower.includes("fintech")
        ? "fintech-ledger-migration"
        : "flash-sale-lock";
    setLoading(false);
    onImportPreset(matched, url);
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
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-brand/15 text-violet">
              <GitPullRequest className="h-4 w-4" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <h2 id="pr-dialog-title" className="font-display text-base font-bold text-fg">
                Import Public GitHub Pull Request
              </h2>
              <p id="pr-dialog-desc" className="mt-0.5 text-xs leading-relaxed text-fg-muted">
                Extracts .sql / Prisma / Drizzle migration files directly from PR diff
              </p>
            </div>
          </div>
          <ModalCloseButton onClose={handleClose} />
        </div>

        <form onSubmit={handleSubmit} className="mt-5 space-y-4">
          <div>
            <label htmlFor="pr-url" className={LABEL_CLASS}>
              GitHub Pull Request URL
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

          <div>
            <p className="text-xs text-fg-subtle">Or start from a sample PR:</p>
            <div className="mt-2 flex flex-wrap gap-2">
              {PRESET_SCENARIOS.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  aria-pressed={url === p.samplePrUrl}
                  onClick={() => setUrl(p.samplePrUrl)}
                  className={cn(
                    "min-h-9 rounded-lg border px-2.5 py-1.5 font-mono-code text-xs transition-colors",
                    url === p.samplePrUrl
                      ? "border-violet bg-brand/15 text-violet"
                      : "border-line-strong bg-fg/[0.04] text-fg-muted hover:border-amber hover:text-fg"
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
              <span>{loading ? "Fetching PR Diff..." : "Fetch & Load into Sandbox"}</span>
            </button>
          </div>
        </form>
      </div>
    </Modal>
  );
}

const PROVIDERS = [
  { id: "gemini", label: "Google Gemini", placeholder: "AIzaSy..." },
  { id: "openai", label: "OpenAI", placeholder: "sk-..." },
] as const;

export function ByokModal({
  open,
  onClose,
  provider,
  apiKey,
  onSave,
}: {
  open: boolean;
  onClose: () => void;
  provider: "gemini" | "openai";
  apiKey: string;
  onSave: (provider: "gemini" | "openai", key: string) => void;
}) {
  const [selectedProvider, setSelectedProvider] = useState<"gemini" | "openai">(provider);
  const [draftKey, setDraftKey] = useState(apiKey);

  const activeProvider = PROVIDERS.find((p) => p.id === selectedProvider) ?? PROVIDERS[0];

  function handleSave(e: React.FormEvent) {
    e.preventDefault();
    onSave(selectedProvider, draftKey.trim());
    onClose();
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      labelledBy="byok-dialog-title"
      describedBy="byok-dialog-desc"
      className="max-w-md"
    >
      <div className="p-5 sm:p-6">
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 items-start gap-3">
            <div className="tone-amber tone-text flex h-10 w-10 shrink-0 items-center justify-center rounded-xl [background:color-mix(in_oklab,var(--tone)_18%,transparent)]">
              <KeyRound className="h-4 w-4" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <h2 id="byok-dialog-title" className="font-display text-base font-bold text-fg">
                Bring Your Own Key (Optional)
              </h2>
              <p id="byok-dialog-desc" className="mt-0.5 text-xs leading-relaxed text-fg-muted">
                Guest sandbox works free; add your key to bypass rate limits
              </p>
            </div>
          </div>
          <ModalCloseButton onClose={onClose} />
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
                    "min-h-11 rounded-xl border px-3 py-2.5 text-xs font-bold uppercase tracking-wider transition-colors",
                    selectedProvider === p.id
                      ? "border-violet bg-brand/15 text-violet dark:bg-brand/25 dark:text-fg"
                      : "border-line-strong bg-fg/[0.03] text-fg-muted hover:text-fg"
                  )}
                >
                  {p.label}
                </button>
              ))}
            </div>
          </fieldset>

          <div>
            <label htmlFor="byok-key" className={LABEL_CLASS}>
              API Key (Session Memory Only)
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
              className={INPUT_CLASS}
            />
          </div>

          <div
            id="byok-key-note"
            className="tinted tone-ok flex items-start gap-2 rounded-xl p-3 text-xs leading-relaxed text-fg-muted"
          >
            <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-ok" aria-hidden="true" />
            <span>
              Sent only via request header{" "}
              <code className="font-mono-code font-semibold text-fg">x-byok-key</code> per audit.
              Never logged or stored on disk.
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
              Clear Key
            </button>
            <button type="submit" className="primary-cta min-h-11 px-5 py-2 text-sm">
              Save for Session
            </button>
          </div>
        </form>
      </div>
    </Modal>
  );
}
