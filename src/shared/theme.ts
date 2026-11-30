import type { ThemeMode } from "./types";

export function resolveEffectiveTheme(mode: ThemeMode): "light" | "dark" {
  if (mode === "light" || mode === "dark") {
    return mode;
  }
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export function applyTheme(mode: ThemeMode): "light" | "dark" {
  const effective = resolveEffectiveTheme(mode);
  document.documentElement.dataset.theme = effective;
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
