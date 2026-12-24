import React from "react";
import type { IncidentState, ServiceHealthStatus } from "@/types/api";

export type BadgeStatus = IncidentState | ServiceHealthStatus;

interface StatusStyle {
  label: string;
  classes: string;
  dotClasses: string;
}

const STATUS_MAP: Record<BadgeStatus, StatusStyle> = {
  OPEN: {
    label: "Open",
    classes: "border-red-300 bg-red-50 text-red-900",
    dotClasses: "bg-red-600",
  },
  INVESTIGATING: {
    label: "Investigating",
    classes: "border-blue-300 bg-blue-50 text-blue-900",
    dotClasses: "bg-blue-600",
  },
  INVESTIGATION_FAILED: {
    label: "Investigation Failed",
    classes: "border-rose-300 bg-rose-50 text-rose-900",
    dotClasses: "bg-rose-700",
  },
  REVIEW_REQUIRED: {
    label: "Review Required",
    classes: "border-amber-300 bg-amber-50 text-amber-900",
    dotClasses: "bg-amber-600",
  },
  MITIGATING: {
    label: "Mitigating",
    classes: "border-indigo-300 bg-indigo-50 text-indigo-900",
    dotClasses: "bg-indigo-600",
  },
  RESOLVED: {
    label: "Resolved",
    classes: "border-emerald-300 bg-emerald-50 text-emerald-900",
    dotClasses: "bg-emerald-600",
  },
  DISMISSED: {
    label: "Dismissed",
    classes: "border-slate-300 bg-slate-100 text-slate-800",
    dotClasses: "bg-slate-500",
  },
  healthy: {
    label: "Healthy",
    classes: "border-emerald-300 bg-emerald-50 text-emerald-900",
    dotClasses: "bg-emerald-600",
  },
  degraded: {
    label: "Degraded",
    classes: "border-amber-300 bg-amber-50 text-amber-900",
    dotClasses: "bg-amber-600",
  },
  down: {
    label: "Down",
    classes: "border-red-300 bg-red-50 text-red-900",
    dotClasses: "bg-red-600",
  },
  unknown: {
    label: "Unknown",
    classes: "border-slate-300 bg-slate-100 text-slate-800",
    dotClasses: "bg-slate-500",
  },
};

export interface StatusBadgeProps {
  status: BadgeStatus;
}

export function StatusBadge({ status }: StatusBadgeProps) {
  const style = STATUS_MAP[status] ?? {
    label: String(status),
    classes: "border-slate-300 bg-slate-100 text-slate-800",
    dotClasses: "bg-slate-500",
  };

  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-semibold ${style.classes}`}
    >
      <span className={`h-1.5 w-1.5 rounded-full ${style.dotClasses}`} aria-hidden="true" />
      <span>{style.label}</span>
    </span>
  );
}
