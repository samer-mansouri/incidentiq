import React from "react";

export interface LoadingStateProps {
  label?: string;
  description?: string;
  compact?: boolean;
}

export function LoadingState({ label = "Loading data", description, compact }: LoadingStateProps) {
  return (
    <div role="status" aria-busy="true" className={compact ? "flex items-center gap-2.5 px-4 py-3" : "flex flex-col items-center px-4 py-10 text-center"}>
      <span className="flex h-4 items-end gap-0.5" aria-hidden="true">
        {[0, 1, 2].map((i) => (
          <span key={i} className="h-full w-1 animate-pulse rounded-sm bg-accent" style={{ animationDelay: `${i * 160}ms` }} />
        ))}
      </span>
      <div className={compact ? undefined : "mt-3"}>
        <p className="text-sm font-medium text-ink">{label}</p>
        {description && <p className="mt-0.5 text-sm text-ink-3">{description}</p>}
      </div>
    </div>
  );
}
