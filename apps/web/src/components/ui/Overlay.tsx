"use client";

import React, { useEffect, useId, useRef } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { IconButton } from "@/components/ui/Button";
import { cx } from "@/components/ui/cx";

const FOCUSABLE =
  'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),summary,[tabindex]:not([tabindex="-1"])';

/** Traps focus, closes on Escape, locks page scroll, and returns focus on close. */
export function useModal(onClose: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const node = ref.current;
    if (node && !node.contains(document.activeElement)) {
      (node.querySelector<HTMLElement>("[data-autofocus]") ?? node).focus();
    }
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        closeRef.current();
        return;
      }
      if (event.key !== "Tab" || !node) return;
      const focusable = Array.from(node.querySelectorAll<HTMLElement>(FOCUSABLE));
      if (focusable.length === 0) {
        event.preventDefault();
        return;
      }
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      const active = document.activeElement;
      if (event.shiftKey && (active === first || active === node)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    node?.addEventListener("keydown", onKeyDown);
    return () => {
      node?.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = overflow;
      previous?.focus?.();
    };
  }, []);

  return ref;
}

interface OverlayProps {
  title: React.ReactNode;
  description?: React.ReactNode;
  onClose: () => void;
  children: React.ReactNode;
  footer?: React.ReactNode;
}

function Overlay({ title, description, onClose, children, footer, variant }: OverlayProps & { variant: "drawer" | "dialog" }) {
  const id = useId();
  const ref = useModal(onClose);
  return createPortal(
    <div className="fixed inset-0 z-50">
      <div className="absolute inset-0 animate-fade-in bg-[rgb(0_0_0/0.45)]" onClick={onClose} aria-hidden="true" />
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby={id}
        tabIndex={-1}
        className={cx(
          "absolute flex flex-col border-line bg-raised shadow-pop focus:outline-none",
          variant === "drawer"
            ? "inset-y-0 right-0 w-full max-w-xl animate-slide-in border-l"
            : "left-1/2 top-[8vh] max-h-[84vh] w-[calc(100%-2rem)] max-w-lg -translate-x-1/2 animate-fade-in rounded-md border"
        )}
      >
        <header className="flex items-start justify-between gap-3 border-b border-line px-4 py-3">
          <div className="min-w-0">
            <h2 id={id} className="text-md font-semibold text-ink">
              {title}
            </h2>
            {description && <div className="text-xs text-ink-3">{description}</div>}
          </div>
          <IconButton label="Close" onClick={onClose} className="-mr-1">
            <X className="h-4 w-4" aria-hidden="true" />
          </IconButton>
        </header>
        <div className="thin-scroll min-h-0 flex-1 overflow-y-auto p-4">{children}</div>
        {footer && <footer className="flex justify-end gap-2 border-t border-line px-4 py-3">{footer}</footer>}
      </div>
    </div>,
    document.body
  );
}

/** Side panel for inspecting a record without losing the page behind it. */
export const Drawer = (props: OverlayProps) => <Overlay {...props} variant="drawer" />;

/** Centred modal for forms and confirmations. */
export const Dialog = (props: OverlayProps) => <Overlay {...props} variant="dialog" />;
