"use client";

import { useSyncExternalStore } from "react";

export type ThemePreference = "system" | "light" | "dark";

export const THEME_KEY = "incidentiq_theme";
const EVENT = "incidentiq:preference";

/** Runs before first paint so the stored theme never flashes. */
export const THEME_BOOT_SCRIPT = `(function(){try{var p=localStorage.getItem("${THEME_KEY}")}catch(e){}var d=p==="dark"||(p!=="light"&&matchMedia("(prefers-color-scheme: dark)").matches);document.documentElement.dataset.theme=d?"dark":"light"})()`;

function read(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function subscribe(onChange: () => void): () => void {
  window.addEventListener(EVENT, onChange);
  window.addEventListener("storage", onChange);
  return () => {
    window.removeEventListener(EVENT, onChange);
    window.removeEventListener("storage", onChange);
  };
}

/** A string preference persisted in localStorage and shared across components. */
export function usePreference(key: string): [string | null, (value: string) => void] {
  const value = useSyncExternalStore(
    subscribe,
    () => read(key),
    () => null
  );
  const update = (next: string) => {
    try {
      window.localStorage.setItem(key, next);
    } catch {
      // Storage can be unavailable in restricted contexts; the change is then lost on reload.
    }
    window.dispatchEvent(new Event(EVENT));
  };
  return [value, update];
}

function systemPrefersDark(): boolean {
  return typeof window.matchMedia === "function" && window.matchMedia("(prefers-color-scheme: dark)").matches;
}

export function applyTheme(preference: ThemePreference): void {
  const dark = preference === "dark" || (preference === "system" && systemPrefersDark());
  document.documentElement.dataset.theme = dark ? "dark" : "light";
}

export function useTheme(): [ThemePreference, (value: ThemePreference) => void] {
  const [stored, store] = usePreference(THEME_KEY);
  const preference: ThemePreference = stored === "light" || stored === "dark" ? stored : "system";
  return [
    preference,
    (next) => {
      store(next);
      applyTheme(next);
    },
  ];
}
