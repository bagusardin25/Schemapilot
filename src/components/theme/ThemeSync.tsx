"use client";

import { useLayoutEffect } from "react";
import { DEFAULT_THEME, THEME_STORAGE_KEY } from "@/lib/theme";
import { applyTheme, readStoredTheme } from "./useTheme";

/**
 * Keeps <html data-theme> in step with the saved preference after hydration.
 *
 * The inline script in <head> already applied it before first paint. This covers:
 * - React Strict Mode in development, which re-mounts and resets <html> attributes
 *   back to the server-rendered default;
 * - the browser chrome colour (meta theme-color);
 * - other open tabs changing the theme.
 */
export function ThemeSync() {
  useLayoutEffect(() => {
    applyTheme(readStoredTheme() ?? DEFAULT_THEME);

    const onStorage = (event: StorageEvent) => {
      if (event.key === THEME_STORAGE_KEY) {
        applyTheme(readStoredTheme() ?? DEFAULT_THEME);
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  return null;
}
