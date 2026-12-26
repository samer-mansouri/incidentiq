import React from "react";

/** Trace line with a single excursion: a signal leaving its baseline. */
export function BrandMark({ className = "h-6 w-6" }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" className={className} aria-hidden="true">
      <rect width="32" height="32" rx="6" className="fill-accent" />
      <path d="M5 18h6l3-9 5 15 3-6h5" fill="none" className="stroke-accent-fg" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
