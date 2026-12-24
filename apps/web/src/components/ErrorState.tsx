import React from "react";
import { AlertTriangle, RotateCcw } from "lucide-react";

export interface ErrorStateProps {
  title?: string;
  message: string;
  code?: string;
  correlationId?: string;
  onRetry?: () => void;
  retryLabel?: string;
}

export function ErrorState({
  title = "Unable to load data",
  message,
  code,
  correlationId,
  onRetry,
  retryLabel = "Retry",
}: ErrorStateProps) {
  return (
    <div
      role="alert"
      className="rounded-lg border border-red-300 bg-red-50 p-5 text-red-950"
    >
      <div className="flex items-start gap-3">
        <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-red-700" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold text-red-950">{title}</h2>
          <p className="mt-1 text-sm text-red-900">{message}</p>
          {(code || correlationId) && (
            <dl className="mt-2 flex flex-wrap gap-x-4 gap-y-1 font-mono text-xs text-red-800">
              {code && (
                <div className="flex gap-1">
                  <dt className="font-semibold">Code:</dt>
                  <dd>{code}</dd>
                </div>
              )}
              {correlationId && (
                <div className="flex gap-1">
                  <dt className="font-semibold">Correlation ID:</dt>
                  <dd className="break-all">{correlationId}</dd>
                </div>
              )}
            </dl>
          )}
          {onRetry && (
            <div className="mt-4">
              <button
                type="button"
                onClick={onRetry}
                className="inline-flex items-center gap-2 rounded-md border border-red-700 bg-red-700 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-red-800 focus:outline-none focus:ring-2 focus:ring-red-600 focus:ring-offset-2"
              >
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                {retryLabel}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
