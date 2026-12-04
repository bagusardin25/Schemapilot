"use client";

import React, { useEffect, useRef, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion } from "motion/react";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";

const FOCUSABLE =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

const subscribeNoop = () => () => {};

/** False during SSR + hydration, true afterwards — lets us portal without a mismatch. */
function useIsClient() {
  return useSyncExternalStore(
    subscribeNoop,
    () => true,
    () => false
  );
}

interface ModalProps {
  open: boolean;
  onClose: () => void;
  /** id of the element that titles the dialog */
  labelledBy: string;
  /** id of the element that describes the dialog */
  describedBy?: string;
  /** Tailwind max-width class for the panel, e.g. "max-w-lg" */
  className?: string;
  children: React.ReactNode;
}

/**
 * Accessible modal dialog.
 * - Rendered in a portal on <body>, so it always sits above the sticky navbar.
 * - Moves focus in on open, keeps Tab inside, closes on Escape / backdrop click,
 *   and returns focus to the trigger on close.
 * - Locks page scroll and makes the rest of the app inert while open.
 * - Bottom sheet on phones, centered card from `sm` up.
 */
export function Modal({ open, onClose, labelledBy, describedBy, className, children }: ModalProps) {
  const isClient = useIsClient();
  const panelRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);

  useEffect(() => {
    onCloseRef.current = onClose;
  });

  useEffect(() => {
    if (!open) return;

    const previouslyFocused = document.activeElement as HTMLElement | null;
    const shell = document.getElementById("app-shell");
    const previousOverflow = document.body.style.overflow;

    shell?.setAttribute("inert", "");
    document.body.style.overflow = "hidden";

    const frame = requestAnimationFrame(() => {
      const panel = panelRef.current;
      if (!panel) return;
      // Skip controls that are display:none at this breakpoint; they cannot take focus.
      const firstVisible = (selector: string) =>
        Array.from(panel.querySelectorAll<HTMLElement>(selector)).find(
          (el) => el.offsetParent !== null
        );
      const target = firstVisible("[data-autofocus]") ?? firstVisible(FOCUSABLE) ?? panel;
      target.focus({ preventScroll: true });
    });

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (event.key !== "Tab") return;

      const panel = panelRef.current;
      if (!panel) return;
      const items = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        (el) => el.offsetParent !== null
      );
      if (items.length === 0) {
        event.preventDefault();
        panel.focus();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      const outside = !panel.contains(active);

      if (event.shiftKey && (active === first || outside)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (active === last || outside)) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener("keydown", onKeyDown);

    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("keydown", onKeyDown);
      shell?.removeAttribute("inert");
      document.body.style.overflow = previousOverflow;
      previouslyFocused?.focus?.({ preventScroll: true });
    };
  }, [open]);

  if (!isClient) return null;

  return createPortal(
    <AnimatePresence>
      {open && (
        <motion.div
          key="modal-scrim"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18 }}
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) onClose();
          }}
          className="fixed inset-0 z-[100] flex items-end justify-center bg-scrim backdrop-blur-md sm:items-center sm:p-4"
        >
          <motion.div
            ref={panelRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby={labelledBy}
            aria-describedby={describedBy}
            tabIndex={-1}
            initial={{ opacity: 0, scale: 0.94, y: 18 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.96, y: 12 }}
            transition={{ type: "spring", stiffness: 320, damping: 28 }}
            className={cn(
              "max-h-[92dvh] w-full overflow-y-auto rounded-t-3xl border border-line-strong bg-overlay text-fg shadow-pop outline-none sm:rounded-3xl",
              className
            )}
          >
            {children}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body
  );
}

export function ModalCloseButton({
  onClose,
  className,
}: {
  onClose: () => void;
  className?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClose}
      aria-label="Close dialog"
      className={cn(
        "inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-line text-fg-subtle transition hover:bg-fg/10 hover:text-fg",
        className
      )}
    >
      <X className="h-4 w-4" aria-hidden="true" />
    </button>
  );
}
