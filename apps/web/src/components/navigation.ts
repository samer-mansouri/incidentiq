import type { ComponentType } from "react";
import {
  Activity,
  BookOpen,
  FlaskConical,
  Gauge,
  Rocket,
  ScrollText,
  Server,
  Settings,
  ShieldCheck,
  Siren,
  Waypoints,
} from "lucide-react";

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
      { href: "/topology", label: "Topology", hint: "Observed and declared dependencies", icon: Waypoints },
      { href: "/infrastructure", label: "Infrastructure", hint: "Sources, events and metrics", icon: Server },
      { href: "/deployments", label: "Deployments", hint: "Releases and configuration changes", icon: Rocket },
    ],
  },
  {
    label: "Improve",
    items: [
      { href: "/reliability", label: "Reliability", hint: "SLOs, budgets and alerts", icon: ShieldCheck },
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
