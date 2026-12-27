import React from "react";
import { cx } from "@/components/ui/cx";

const LEVELS: Record<string, [label: string, bars: number, tone: string]> = {
  critical: ["Critical", 4, "text-critical"],
  high: ["High", 3, "text-serious"],
  medium: ["Medium", 2, "text-warning"],
  low: ["Low", 1, "text-info"],
};

/** Severity reads from both bar count and label, so it never depends on colour. */
export function SeverityBadge({ severity }: { severity: string }) {
  const [label, bars, tone] = LEVELS[severity] ?? [String(severity), 0, "text-ink-3"];
  return (
    <span className={cx("inline-flex items-center gap-1.5 whitespace-nowrap text-xs font-medium", tone)}>
      <span aria-hidden="true" className="flex h-3 items-end gap-px">
        {[1, 2, 3, 4].map((step) => (
          <span
            key={step}
            className={cx("w-[3px] rounded-[1px]", step <= bars ? "bg-current" : "bg-line-strong")}
            style={{ height: `${25 * step}%` }}
          />
        ))}
      </span>
      <span>{label}</span>
    </span>
  );
}

const LOG_TONES: Record<string, string> = {
  FATAL: "text-critical",
  CRITICAL: "text-critical",
  ERROR: "text-critical",
  WARN: "text-warning",
  WARNING: "text-warning",
  INFO: "text-ink-2",
  DEBUG: "text-ink-3",
  TRACE: "text-ink-3",
};

export function LogLevel({ level }: { level: string }) {
  return <span className={cx("font-mono text-xs font-medium", LOG_TONES[level] ?? "text-ink-2")}>{level}</span>;
}
