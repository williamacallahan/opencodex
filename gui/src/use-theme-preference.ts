import { useEffect, useState } from "react";
import type { ThemeMode } from "./components/theme-switch";

const THEME_KEY = "ocx-theme";

function readStoredTheme(): ThemeMode {
  const t = localStorage.getItem(THEME_KEY);
  return t === "light" || t === "dark" ? t : "system";
}

/** The stored theme choice, mirrored to the document's `data-theme` attribute. */
export function useThemePreference() {
  const [theme, setTheme] = useState<ThemeMode>(readStoredTheme);
  useEffect(() => {
    const el = document.documentElement;
    if (theme === "system") { el.removeAttribute("data-theme"); localStorage.removeItem(THEME_KEY); }
    else { el.setAttribute("data-theme", theme); localStorage.setItem(THEME_KEY, theme); }
  }, [theme]);
  return { theme, setTheme };
}
