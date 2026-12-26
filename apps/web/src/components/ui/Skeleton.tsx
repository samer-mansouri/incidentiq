import React from "react";
import { cx } from "@/components/ui/cx";

/** Placeholder that keeps the final layout while data loads. */
export function Skeleton({ className }: { className?: string }) {
  return <div aria-hidden="true" className={cx("animate-pulse rounded bg-line/70", className)} />;
}

export function SkeletonRows({ rows = 6, label }: { rows?: number; label: string }) {
  return (
    <div role="status" aria-busy="true" className="space-y-3 p-4">
      <span className="sr-only">{label}</span>
      {Array.from({ length: rows }, (_, i) => (
        <Skeleton key={i} className={cx("h-4", i % 3 === 1 ? "w-4/5" : i % 3 === 2 ? "w-11/12" : "w-full")} />
      ))}
    </div>
  );
}
