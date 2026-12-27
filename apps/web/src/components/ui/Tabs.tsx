"use client";

import React, { useRef } from "react";
import { cx } from "@/components/ui/cx";

export interface TabItem<T extends string> {
  id: T;
  label: string;
  count?: number | null;
}

export interface TabsProps<T extends string> {
  label: string;
  idBase: string;
  items: Array<TabItem<T>>;
  value: T;
  onChange: (value: T) => void;
}

/** Tab strip with arrow-key navigation. Pair with `TabPanel` using the same `idBase`. */
export function Tabs<T extends string>({ label, idBase, items, value, onChange }: TabsProps<T>) {
  const refs = useRef<Record<string, HTMLButtonElement | null>>({});
  const move = (event: React.KeyboardEvent) => {
    const index = items.findIndex((item) => item.id === value);
    const target =
      event.key === "ArrowRight" ? index + 1 : event.key === "ArrowLeft" ? index - 1 : event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : null;
    if (target === null) return;
    event.preventDefault();
    const next = items[(target + items.length) % items.length]!;
    onChange(next.id);
    refs.current[next.id]?.focus();
  };
  return (
    <div role="tablist" aria-label={label} onKeyDown={move} className="thin-scroll flex gap-1 overflow-x-auto overflow-y-hidden border-b border-line">
      {items.map((item) => {
        const active = item.id === value;
        return (
          <button
            key={item.id}
            ref={(el) => {
              refs.current[item.id] = el;
            }}
            type="button"
            role="tab"
            id={`${idBase}-tab-${item.id}`}
            aria-selected={active}
            aria-controls={active ? `${idBase}-panel-${item.id}` : undefined}
            tabIndex={active ? 0 : -1}
            onClick={() => onChange(item.id)}
            className={cx(
              "-mb-px whitespace-nowrap border-b-2 px-3 py-2 text-sm font-medium transition-colors -outline-offset-2",
              active ? "border-accent text-ink" : "border-transparent text-ink-3 hover:text-ink"
            )}
          >
            {item.label}
            {item.count !== null && item.count !== undefined && (
              <span className="num ml-1.5 text-xs font-normal text-ink-3">{item.count}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}

export function TabPanel({ idBase, id, children, className }: { idBase: string; id: string; children: React.ReactNode; className?: string }) {
  return (
    <div role="tabpanel" id={`${idBase}-panel-${id}`} aria-labelledby={`${idBase}-tab-${id}`} className={cx("animate-fade-in pt-4", className)}>
      {children}
    </div>
  );
}

export interface SegmentedProps<T extends string> {
  label: string;
  options: Array<{ value: T; label: string }>;
  value: T;
  onChange: (value: T) => void;
}

/** Small set of mutually exclusive view options, such as a time range. */
export function Segmented<T extends string>({ label, options, value, onChange }: SegmentedProps<T>) {
  return (
    <div role="group" aria-label={label} className="inline-flex h-8 rounded border border-line-strong bg-surface p-0.5">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={option.value === value}
          onClick={() => onChange(option.value)}
          className={cx(
            "num rounded-sm px-2.5 text-xs font-medium transition-colors",
            option.value === value ? "bg-accent-soft text-accent" : "text-ink-2 hover:text-ink"
          )}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}
