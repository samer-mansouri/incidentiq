"use client";

import React, { useEffect, useRef, useState } from "react";
import { cx } from "@/components/ui/cx";

export interface MenuProps {
  label: string;
  trigger: React.ReactNode;
  triggerClassName?: string;
  children: (close: () => void) => React.ReactNode;
  align?: "left" | "right";
}

/** Disclosure panel anchored to its trigger. Closes on Escape, outside click, or focus leaving. */
export function Menu({ label, trigger, triggerClassName, children, align = "right" }: MenuProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onPointer);
    return () => document.removeEventListener("pointerdown", onPointer);
  }, [open]);

  return (
    <div
      ref={rootRef}
      className="relative"
      onKeyDown={(event) => {
        if (event.key === "Escape" && open) {
          event.stopPropagation();
          setOpen(false);
          buttonRef.current?.focus();
        }
      }}
      onBlur={(event) => {
        if (event.relatedTarget && !rootRef.current?.contains(event.relatedTarget as Node)) setOpen(false);
      }}
    >
      <button
        ref={buttonRef}
        type="button"
        aria-label={label}
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        className={triggerClassName}
      >
        {trigger}
      </button>
      {open && (
        <div
          className={cx(
            "absolute top-full z-40 mt-1.5 w-64 animate-fade-in rounded-md border border-line bg-raised p-1.5 shadow-pop",
            align === "right" ? "right-0" : "left-0"
          )}
        >
          {children(() => setOpen(false))}
        </div>
      )}
    </div>
  );
}

export const menuItemClass =
  "flex w-full items-center gap-2.5 rounded px-2.5 py-1.5 text-left text-sm text-ink-2 transition-colors hover:bg-sunken hover:text-ink disabled:opacity-50";
