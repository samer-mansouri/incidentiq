"use client";

import React, { useEffect, useSyncExternalStore } from "react";
import { CheckCircle2, X, XCircle } from "lucide-react";

interface ToastItem {
  id: number;
  tone: "ok" | "critical";
  message: string;
}

const NONE: ToastItem[] = [];
let items: ToastItem[] = NONE;
let nextId = 1;
const listeners = new Set<() => void>();

function publish(next: ToastItem[]) {
  items = next;
  listeners.forEach((listener) => listener());
}

function dismiss(id: number) {
  publish(items.filter((item) => item.id !== id));
}

/** Confirms the outcome of an action. Persistent problems belong in the page, not here. */
export function notify(message: string, tone: ToastItem["tone"] = "ok") {
  publish([...items.slice(-2), { id: nextId++, tone, message }]);
}

function Toast({ item }: { item: ToastItem }) {
  useEffect(() => {
    const timer = window.setTimeout(() => dismiss(item.id), item.tone === "ok" ? 5000 : 9000);
    return () => window.clearTimeout(timer);
  }, [item]);
  const Icon = item.tone === "ok" ? CheckCircle2 : XCircle;
  return (
    <div className="flex animate-fade-in items-start gap-2.5 rounded-md border border-line bg-raised px-3 py-2.5 text-sm text-ink shadow-pop">
      <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${item.tone === "ok" ? "text-ok" : "text-critical"}`} aria-hidden="true" />
      <p className="min-w-0 flex-1 break-words">{item.message}</p>
      <button type="button" aria-label="Dismiss notification" onClick={() => dismiss(item.id)} className="rounded text-ink-3 hover:text-ink">
        <X className="h-4 w-4" aria-hidden="true" />
      </button>
    </div>
  );
}

export function Toaster() {
  const current = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => items,
    () => NONE
  );
  return (
    <div aria-live="polite" className="fixed bottom-4 right-4 z-[60] flex w-80 max-w-[calc(100vw-2rem)] flex-col gap-2">
      {current.map((item) => (
        <Toast key={item.id} item={item} />
      ))}
    </div>
  );
}
