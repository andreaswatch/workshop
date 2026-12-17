export type Theme = "dark" | "light";

const STORAGE_KEY = "workshop-theme";

const THEME_COLORS: Record<Theme, string> = {
  dark: "#0e131b",
  light: "#eef1f6",
};

function systemTheme(): Theme {
  return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

export function getTheme(): Theme {
  return document.documentElement.dataset.theme === "light" ? "light" : "dark";
}

export function applyTheme(theme: Theme, persist = true): void {
  if (persist) localStorage.setItem(STORAGE_KEY, theme);
  document.documentElement.dataset.theme = theme;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", THEME_COLORS[theme]);
  window.dispatchEvent(new CustomEvent<Theme>("workshop-theme-change", { detail: theme }));
}

export function initTheme(): Theme {
  const stored = localStorage.getItem(STORAGE_KEY);
  const theme: Theme = stored === "light" || stored === "dark" ? stored : systemTheme();
  applyTheme(theme, false);
  return theme;
}

export function onThemeChange(handler: (theme: Theme) => void): () => void {
  const listener = (event: Event) => {
    handler((event as CustomEvent<Theme>).detail ?? getTheme());
  };
  window.addEventListener("workshop-theme-change", listener);
  return () => window.removeEventListener("workshop-theme-change", listener);
}
