"use client";

import React, { useEffect, useRef, useState } from "react";
import { motion, useInView, useReducedMotion } from "motion/react";
import { cn } from "@/lib/utils";

const EASE = [0.22, 1, 0.36, 1] as const;

/**
 * Architectural hairline crosshair (+) placed at intersections between the landing page's
 * vertical framing rails and horizontal section rules (desktop lg+ only).
 */
export function CrosshairRow({ position = "top" }: { position?: "top" | "bottom" }) {
  const y = position === "top" ? "-top-[5px]" : "-bottom-[5px]";
  return (
    <div
      aria-hidden="true"
      className={cn(
        "pointer-events-none absolute inset-x-0 z-20 mx-auto hidden max-w-7xl lg:block",
        y
      )}
    >
      <CrosshairMark className="absolute -left-[5px] top-0" />
      <CrosshairMark className="absolute -right-[5px] top-0" />
    </div>
  );
}

function CrosshairMark({ className }: { className?: string }) {
  return (
    <svg
      width="11"
      height="11"
      viewBox="0 0 11 11"
      fill="none"
      className={className}
      style={{ color: "var(--crosshair)" }}
    >
      <path d="M5.5 0V11M0 5.5H11" stroke="currentColor" strokeWidth="1" />
    </svg>
  );
}

/**
 * Quiet scroll-triggered entrance for headings, copy blocks and cards.
 * GPU-composited (opacity + translateY only) and disabled automatically under reduced motion.
 */
export function ScrollReveal({
  children,
  delay = 0,
  y = 14,
  className,
}: {
  children: React.ReactNode;
  delay?: number;
  y?: number;
  className?: string;
}) {
  const reduceMotion = useReducedMotion();
  if (reduceMotion) return <div className={className}>{children}</div>;
  return (
    <motion.div
      initial={{ opacity: 0, y }}
      whileInView={{ opacity: 1, y: 0 }}
      viewport={{ once: true, amount: 0.14 }}
      transition={{ duration: 0.5, delay, ease: EASE }}
      className={className}
    >
      {children}
    </motion.div>
  );
}

/**
 * Counts smoothly from 0 to `target` once when scrolled into view (tabular-nums friendly).
 * Falls back to the final number immediately for SSR and prefers-reduced-motion.
 */
export function AnimatedNumber({
  target,
  decimals = 0,
  durationMs = 750,
  delayMs = 0,
}: {
  target: number;
  decimals?: number;
  durationMs?: number;
  delayMs?: number;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const inView = useInView(ref, { once: true, amount: 0.35 });
  const reduceMotion = useReducedMotion();
  const [value, setValue] = useState(target);
  const animatedRef = useRef(false);

  useEffect(() => {
    if (!inView || reduceMotion || animatedRef.current) return;
    animatedRef.current = true;
    let raf = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const run = () => {
      const start = performance.now();
      const tick = (now: number) => {
        const t = Math.min(1, (now - start) / durationMs);
        const eased = 1 - Math.pow(1 - t, 3);
        setValue(target * eased);
        if (t < 1) raf = requestAnimationFrame(tick);
        else setValue(target);
      };
      setValue(0);
      raf = requestAnimationFrame(tick);
    };
    if (delayMs > 0) timer = setTimeout(run, delayMs);
    else run();
    return () => {
      if (timer) clearTimeout(timer);
      cancelAnimationFrame(raf);
    };
  }, [inView, reduceMotion, target, durationMs, delayMs]);

  return <span ref={ref}>{decimals > 0 ? value.toFixed(decimals) : Math.round(value)}</span>;
}

/**
 * Streams a code block line by line once scrolled into view (and replays crisply when
 * `triggerKey` changes, e.g. switching API tabs or failure domains).
 *
 * Every line stays mounted so the container height never shifts (zero CLS) and full text
 * remains available to SSR and screen readers.
 */
export function StreamingCode({
  code,
  triggerKey,
  renderLine,
  lineDelayMs = 46,
  startDelayMs = 0,
  showCursor = true,
  className,
  ariaLabel,
}: {
  code: string;
  triggerKey: string;
  renderLine?: (line: string, index: number) => React.ReactNode;
  lineDelayMs?: number;
  startDelayMs?: number;
  showCursor?: boolean;
  className?: string;
  ariaLabel?: string;
}) {
  const ref = useRef<HTMLPreElement>(null);
  const inView = useInView(ref, { once: true, amount: 0.2 });
  const reduceMotion = useReducedMotion();
  const lines = code.split("\n");
  const total = lines.length;
  const [shown, setShown] = useState(total);

  useEffect(() => {
    if (reduceMotion) {
      setShown(total);
      return;
    }
    if (!inView) {
      setShown(0);
      return;
    }
    setShown(0);
    let interval: ReturnType<typeof setInterval> | null = null;
    const kick = setTimeout(() => {
      setShown(1);
      if (total <= 1) return;
      interval = setInterval(() => {
        setShown((prev) => {
          if (prev >= total) {
            if (interval) clearInterval(interval);
            return total;
          }
          return prev + 1;
        });
      }, lineDelayMs);
    }, startDelayMs);
    return () => {
      clearTimeout(kick);
      if (interval) clearInterval(interval);
    };
  }, [inView, reduceMotion, triggerKey, total, lineDelayMs, startDelayMs]);

  const streaming = !reduceMotion && inView && shown > 0 && shown < total;

  return (
    <pre ref={ref} tabIndex={0} aria-label={ariaLabel} className={className}>
      {lines.map((line, i) => {
        const visible = reduceMotion || i < shown;
        const isCurrent = streaming && i === shown - 1;
        return (
          <span
            key={`${triggerKey}-${i}`}
            className={cn(
              "block transition-[opacity,transform] duration-200 ease-out",
              visible ? "translate-y-0 opacity-100" : "translate-y-1 opacity-0"
            )}
          >
            {line === "" ? "\u00A0" : renderLine ? renderLine(line, i) : line}
            {showCursor && isCurrent && (
              <span
                aria-hidden="true"
                className="stream-cursor ml-1 inline-block h-[0.95em] w-[6px] translate-y-[2px] rounded-[1px] bg-accent"
              />
            )}
          </span>
        );
      })}
    </pre>
  );
}
