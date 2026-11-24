import { useEffect, useState } from "react";
import type { Theme } from "../electron/bridge.js";

export type { Theme } from "../electron/bridge.js";
const storageKey = "econnect.theme.v1";
const systemQuery = "(prefers-color-scheme: dark)";

function readTheme(): Theme {
  try {
    const value = localStorage.getItem(storageKey);
    if (value === "light" || value === "dark" || value === "system") return value;
  } catch { /* Appearance still works with storage disabled. */ }
  return window.ecDesktop?.initialTheme ?? "system";
}

let transition: ViewTransition | undefined;

function applyTheme(theme: Theme, systemDark: boolean) {
  const root = document.documentElement;
  const next = theme === "system" ? (systemDark ? "dark" : "light") : theme;
  const set = () => {
    root.dataset.theme = next;
    root.style.colorScheme = next;
  };
  transition?.skipTransition();
  transition = undefined;
  root.classList.remove("is-theme-fading");
  if (!root.dataset.theme || root.dataset.theme === next || !document.startViewTransition ||
      document.visibilityState !== "visible" || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    set();
    return;
  }
  root.classList.add("is-theme-fading");
  try {
    // A skipped transition can still call its update. Do not let it overwrite a newer choice.
    const current = document.startViewTransition(() => { if (transition === current) set(); });
    transition = current;
    const finish = () => {
      if (transition !== current) return;
      transition = undefined;
      root.classList.remove("is-theme-fading");
      set();
    };
    void current.ready.catch(() => undefined);
    void current.finished.then(finish, finish);
  } catch {
    root.classList.remove("is-theme-fading");
    set();
  }
}

export function useTheme() {
  const [theme, setTheme] = useState<Theme>(readTheme);
  useEffect(() => {
    const query = window.matchMedia(systemQuery);
    const sync = () => applyTheme(theme, query.matches);
    sync();
    try { localStorage.setItem(storageKey, theme); } catch { /* Storage may be disabled. */ }
    void window.ecDesktop?.setTheme?.(theme).catch(() => undefined);
    if (theme !== "system") return;
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, [theme]);
  return [theme, setTheme] as const;
}
