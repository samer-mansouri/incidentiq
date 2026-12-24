import React from "react";
import { Loader2 } from "lucide-react";

export interface LoadingStateProps {
  label?: string;
  description?: string;
  compact?: boolean;
}

export function LoadingState({
  label = "Loading data",
  description,
  compact = false,
}: LoadingStateProps) {
  return (
    <div
      role="status"
      aria-live="polite"
      className={`flex flex-col items-center justify-center rounded-lg border border-slate-200 bg-white text-center ${
        compact ? "px-4 py-6" : "px-6 py-12"
      }`}
    >
      <Loader2 className="h-6 w-6 animate-spin text-slate-700" aria-hidden="true" />
      <p className="mt-3 text-sm font-medium text-slate-900">{label}</p>
      {description ? <p className="mt-1 text-xs text-slate-600">{description}</p> : null}
    </div>
  );
}
