import React from "react";
import { AlertTriangle } from "lucide-react";
import { Button } from "@/components/ui/Button";

export interface ErrorStateProps {
  title?: string;
  message: string;
  code?: string;
  correlationId?: string;
  onRetry?: () => void;
  retryLabel?: string;
}

export function ErrorState({ title = "Unable to load data", message, code, correlationId, onRetry, retryLabel = "Retry" }: ErrorStateProps) {
  return (
    <div role="alert" className="rounded-md border border-critical/30 bg-critical-soft px-4 py-3 text-sm">
      <div className="flex items-start gap-2.5">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-critical" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p className="font-medium text-critical">{title}</p>
          <p className="mt-0.5 break-words text-ink-2">{message}</p>
          {(code || correlationId) && (
            <p className="mt-1.5 break-all font-mono text-2xs text-ink-2">
              {code}
              {code && correlationId ? " · " : ""}
              {correlationId ? `ref ${correlationId}` : ""}
            </p>
          )}
        </div>
        {onRetry && (
          <Button size="sm" onClick={onRetry}>
            {retryLabel}
          </Button>
        )}
      </div>
    </div>
  );
}
