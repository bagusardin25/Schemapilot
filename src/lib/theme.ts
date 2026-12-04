export type Theme = "light" | "dark";

export const THEME_STORAGE_KEY = "sp-theme";

/**
 * Theme shown to first-time visitors (before they use the toggle).
 * SchemaPilot's signature look is the cosmic night theme, so that stays the default.
 */
export const DEFAULT_THEME: Theme = "dark";

/** Browser chrome colour (mobile address bar) per theme — matches --canvas. */
export const THEME_COLORS: Record<Theme, string> = {
  dark: "#040507",
  light: "#f5f4fa",
};

export function isTheme(value: unknown): value is Theme {
  return value === "light" || value === "dark";
}

/**
 * Inlined in <head> so the saved theme is applied while the HTML is still being
 * parsed — before the first paint — which prevents a flash of the wrong theme.
 */
export const themeInitScript = `(function(){try{var t=localStorage.getItem("${THEME_STORAGE_KEY}");if(t==="light"||t==="dark"){document.documentElement.setAttribute("data-theme",t)}}catch(e){}})()`;
