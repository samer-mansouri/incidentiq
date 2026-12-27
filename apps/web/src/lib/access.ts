import type { IncidentState, Project, User } from "@/types/api";

/** Holds recorded results. The API refuses changes to it, so the console does not offer any. */
export const isRecorded = (project?: { slug?: string } | null): boolean => project?.slug === "recorded-demonstrations";

/** The role a person was given, whatever the project allows. */
export function assignedRole(project: Project | null, user: User | null): string {
  return (project?.role ?? user?.role ?? "").toLowerCase();
}

/** Mirrors the API's role checks so unavailable actions are explained up front. The API stays authoritative. */
export function roleOf(project: Project | null, user: User | null): string {
  return isRecorded(project) ? "viewer" : assignedRole(project, user);
}

export const isAdmin = (role: string) => role === "admin";
export const canLead = (role: string) => role === "admin" || role === "incident_lead";
export const canOperate = (role: string) => canLead(role) || role === "engineer";

export const TRANSITIONS: Record<IncidentState, IncidentState[]> = {
  OPEN: ["INVESTIGATING", "DISMISSED"],
  INVESTIGATING: ["REVIEW_REQUIRED", "INVESTIGATION_FAILED", "DISMISSED"],
  INVESTIGATION_FAILED: ["INVESTIGATING", "DISMISSED"],
  REVIEW_REQUIRED: ["MITIGATING", "OPEN", "INVESTIGATING", "DISMISSED"],
  MITIGATING: ["RESOLVED", "INVESTIGATING"],
  RESOLVED: ["OPEN"],
  DISMISSED: ["OPEN"],
};

/** Only same-site paths are followed; `//host` and `/\\host` would leave the application. */
export function safeNextPath(next: string | null): string {
  return next && /^\/(?![/\\])/.test(next) ? next : "/";
}
