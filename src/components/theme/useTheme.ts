"use client";

import { useCallback, useSyncExternalStore } from "react";
import {
  DEFAULT_THEME,
  THEME_COLORS,
  THEME_STORAGE_KEY,
  isTheme,
  type Theme,
} from "@/lib/theme";

const THEME_EVENT = "sp-theme-change";

/** The <html data-theme> attribute is the single source of truth. */
export function readDomTheme(): Theme {
  return document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark";
}

export function readStoredTheme(): Theme | null {
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    return isTheme(stored) ? stored : null;
  } catch {
    return null;
  }
}

/** Writes the theme to the DOM and notifies every useTheme() subscriber. Idempotent. */
export function applyTheme(theme: Theme) {
  const root = document.documentElement;
  if (root.getAttribute("data-theme") !== theme) {
    root.setAttribute("data-theme", theme);
  }
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute("content", THEME_COLORS[theme]);
  window.dispatchEvent(new Event(THEME_EVENT));
}

/** Persists the choice and switches with a single page-level crossfade. */
export function commitTheme(next: Theme) {
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, next);
  } catch {
    // Storage can be unavailable (private mode / blocked): the switch still applies for this visit.
  }

  const root = document.documentElement;
  const swap = () => {
    // Suppress per-element colour transitions so the whole page changes as one.
    root.setAttribute("data-theme-switching", "");
    applyTheme(next);
    requestAnimationFrame(() => {
      requestAnimationFrame(() => root.removeAttribute("data-theme-switching"));
    });
  };

  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const doc = document as Document & {
    startViewTransition?: (update: () => void) => unknown;
  };

  if (!reduceMotion && typeof doc.startViewTransition === "function") {
    doc.startViewTransition(swap);
  } else {
    swap();
  }
}

function subscribe(onChange: () => void) {
  window.addEventListener(THEME_EVENT, onChange);
  return () => window.removeEventListener(THEME_EVENT, onChange);
}

function getServerSnapshot(): Theme {
  return DEFAULT_THEME;
}

export function useTheme() {
  const theme = useSyncExternalStore(subscribe, readDomTheme, getServerSnapshot);

  const setTheme = useCallback((next: Theme) => commitTheme(next), []);
  const toggleTheme = useCallback(
    () => commitTheme(readDomTheme() === "dark" ? "light" : "dark"),
    []
  );

  return { theme, setTheme, toggleTheme };
}
