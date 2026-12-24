import React from "react";
import type { IncidentSeverity } from "@/types/api";

interface SeverityStyle {
  label: string;
  classes: string;
}

const SEVERITY_MAP: Record<IncidentSeverity, SeverityStyle> = {
  critical: {
    label: "Critical",
    classes: "border-red-400 bg-red-100 text-red-950",
  },
  high: {
    label: "High",
    classes: "border-orange-300 bg-orange-50 text-orange-950",
  },
  medium: {
    label: "Medium",
    classes: "border-amber-300 bg-amber-50 text-amber-950",
  },
  low: {
    label: "Low",
    classes: "border-slate-300 bg-slate-100 text-slate-800",
  },
};

export interface SeverityBadgeProps {
  severity: IncidentSeverity;
}

export function SeverityBadge({ severity }: SeverityBadgeProps) {
  const style = SEVERITY_MAP[severity] ?? {
    label: String(severity),
    classes: "border-slate-300 bg-slate-100 text-slate-800",
  };

  return (
    <span
      className={`inline-flex items-center rounded border px-2 py-0.5 font-mono text-xs font-semibold uppercase tracking-wide ${style.classes}`}
    >
      {style.label}
    </span>
  );
}
