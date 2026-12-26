import React from "react";
import { cx } from "@/components/ui/cx";

type Tone = "critical" | "serious" | "warning" | "ok" | "info" | "neutral";
/** Solid marks a settled condition, ring a passive one, pulse work in progress. */
type Mark = "solid" | "ring" | "pulse";

const STATUSES: Record<string, [label: string, tone: Tone, mark: Mark]> = {
  OPEN: ["Open", "critical", "solid"],
  INVESTIGATING: ["Investigating", "info", "pulse"],
  INVESTIGATION_FAILED: ["Investigation Failed", "serious", "solid"],
  REVIEW_REQUIRED: ["Review Required", "warning", "solid"],
  MITIGATING: ["Mitigating", "info", "solid"],
  RESOLVED: ["Resolved", "ok", "solid"],
  DISMISSED: ["Dismissed", "neutral", "ring"],

  healthy: ["Healthy", "ok", "solid"],
  degraded: ["Degraded", "warning", "solid"],
  down: ["Down", "critical", "solid"],
  unknown: ["Unknown", "neutral", "ring"],
  breached: ["Breaching", "critical", "solid"],
  no_data: ["No data", "neutral", "ring"],
  silence: ["No telemetry", "warning", "ring"],
  insufficient_sample: ["Too few requests", "neutral", "ring"],

  QUEUED: ["Queued", "neutral", "pulse"],
  RUNNING: ["Running", "info", "pulse"],
  COMPLETED: ["Completed", "ok", "solid"],
  FAILED: ["Failed", "critical", "solid"],
  CANCELLED: ["Cancelled", "neutral", "ring"],
  INSUFFICIENT_EVIDENCE: ["Insufficient Evidence", "warning", "ring"],
  PARTIAL: ["Partial", "warning", "ring"],
  PENDING: ["Pending", "neutral", "ring"],

  CREATED: ["Created", "neutral", "ring"],
  FAULT_ACTIVE: ["Fault Active", "critical", "pulse"],
  RECOVERING: ["Recovering", "warning", "pulse"],
  FINISHED: ["Finished", "ok", "solid"],

  pending: ["Pending", "neutral", "pulse"],
  indexing: ["Indexing", "info", "pulse"],
  active: ["Active", "ok", "solid"],
  failed: ["Failed", "critical", "solid"],
  deactivated: ["Deactivated", "neutral", "ring"],
  superseded: ["Superseded", "neutral", "ring"],

  reporting: ["Reporting", "ok", "solid"],
  silent: ["Silent", "warning", "solid"],
  never_seen: ["Never seen", "neutral", "ring"],
  revoked: ["Revoked", "critical", "ring"],

  none: ["On target", "ok", "solid"],
  slow_burn: ["Slow burn", "warning", "solid"],
  fast_burn: ["Fast burn", "critical", "pulse"],

  validated: ["Validated", "ok", "solid"],
  unverified: ["Unverified", "warning", "ring"],
  rejected: ["Rejected", "critical", "ring"],

  delivered: ["Delivered", "ok", "solid"],
  leading: ["Leading", "info", "solid"],
  alternative: ["Alternative", "neutral", "ring"],

  ok: ["OK", "ok", "solid"],
  empty: ["Empty", "neutral", "ring"],
  error: ["Error", "critical", "solid"],
  skipped: ["Skipped", "neutral", "ring"],
  succeeded: ["Succeeded", "ok", "solid"],
  running: ["Running", "info", "pulse"],
  completed: ["Completed", "ok", "solid"],
};

const TONES: Record<Tone, string> = {
  critical: "text-critical",
  serious: "text-serious",
  warning: "text-warning",
  ok: "text-ok",
  info: "text-info",
  neutral: "text-ink-3",
};

export function StatusBadge({ status }: { status: string }) {
  const [label, tone, mark] = STATUSES[status] ?? [String(status), "neutral", "ring"];
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-xs font-medium text-ink">
      <span
        aria-hidden="true"
        className={cx(
          "h-2 w-2 shrink-0 rounded-full",
          TONES[tone],
          mark === "ring" ? "border-[1.5px] border-current" : "bg-current",
          mark === "pulse" && "animate-pulse"
        )}
      />
      <span>{label}</span>
    </span>
  );
}

const CONFIDENCE: Record<string, [string, number]> = {
  high: ["High confidence", 3],
  medium: ["Medium confidence", 2],
  low: ["Low confidence", 1],
};

/** The model reports a level, not a probability, so no percentage is ever shown. */
export function ConfidenceBadge({ level }: { level: string }) {
  const [label, filled] = CONFIDENCE[level] ?? [`${level} confidence`, 0];
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-xs font-medium text-ink-2">
      <span aria-hidden="true" className="flex gap-0.5">
        {[1, 2, 3].map((step) => (
          <span key={step} className={cx("h-1.5 w-3 rounded-sm", step <= filled ? "bg-ink-2" : "bg-line")} />
        ))}
      </span>
      <span>{label}</span>
    </span>
  );
}
