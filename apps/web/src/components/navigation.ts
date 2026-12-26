import type { ComponentType } from "react";
import { Activity, BookOpen, FlaskConical, Gauge, ScrollText, Settings, Siren } from "lucide-react";

export interface NavItem {
  href: string;
  label: string;
  hint: string;
  icon: ComponentType<{ className?: string }>;
}

export const NAV_GROUPS: Array<{ label: string; items: NavItem[] }> = [
  {
    label: "Operate",
    items: [
      { href: "/", label: "Overview", hint: "Service health and activity", icon: Activity },
      { href: "/incidents", label: "Incidents", hint: "Triage and investigate", icon: Siren },
      { href: "/evidence", label: "Telemetry", hint: "Logs, traces and service map", icon: ScrollText },
    ],
  },
  {
    label: "Improve",
    items: [
      { href: "/knowledge", label: "Knowledge", hint: "Sources used for retrieval", icon: BookOpen },
      { href: "/evaluations", label: "Evaluations", hint: "Measured investigation quality", icon: Gauge },
      { href: "/simulator", label: "Simulator", hint: "Controlled fault experiments", icon: FlaskConical },
    ],
  },
  {
    label: "Manage",
    items: [{ href: "/settings", label: "Settings", hint: "Account, services and keys", icon: Settings }],
  },
];

export const NAV_ITEMS = NAV_GROUPS.flatMap((group) => group.items);

export function isNavActive(pathname: string | null, href: string): boolean {
  if (!pathname) return false;
  return href === "/" ? pathname === "/" : pathname === href || pathname.startsWith(`${href}/`);
}
