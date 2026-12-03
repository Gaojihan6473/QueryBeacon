import type { ThemeMode } from "./types";

let themeTransitionFrame = 0;

export function readInitialThemeMode(): ThemeMode {
  const mode = new URLSearchParams(window.location.search).get("theme");
  return mode === "light" || mode === "dark" ? mode : "system";
}

export function resolveEffectiveTheme(mode: ThemeMode): "light" | "dark" {
  if (mode === "light" || mode === "dark") {
    return mode;
  }
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export function applyTheme(mode: ThemeMode): "light" | "dark" {
  const effective = resolveEffectiveTheme(mode);
  const root = document.documentElement;
  if (root.dataset.theme === effective) return effective;

  root.classList.add("qb-theme-switch");
  root.dataset.theme = effective;
  window.cancelAnimationFrame(themeTransitionFrame);
  themeTransitionFrame = window.requestAnimationFrame(() => {
    themeTransitionFrame = window.requestAnimationFrame(() => {
      root.classList.remove("qb-theme-switch");
    });
  });
  return effective;
}

export function subscribeSystemTheme(
  mode: ThemeMode,
  onChange: (effective: "light" | "dark") => void,
): () => void {
  const mq = window.matchMedia("(prefers-color-scheme: dark)");
  const handler = () => {
    if (mode === "system") {
      const effective = applyTheme("system");
      onChange(effective);
    }
  };
  mq.addEventListener("change", handler);
  return () => mq.removeEventListener("change", handler);
}
