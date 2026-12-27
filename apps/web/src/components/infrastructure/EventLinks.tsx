"use client";

import React from "react";
import Link from "next/link";
import { humanize } from "@/lib/format";
import type { EventLink } from "@/types/api";

const USE = { supports: "Supports", contradicts: "Contradicts" } as const;

export const eventHref = (projectId: string, eventId: string) => `/infrastructure?${new URLSearchParams({ view: "events", range: "all", project: projectId, event: eventId })}`;

/** Says why an event belongs to an incident, using only links that were stored. */
export function EventLinks({ incidentId, links }: { incidentId: string; links: EventLink[] }) {
  const alerts = links.filter((l) => l.type === "alert").length;
  return (
    <ul className="space-y-1 text-xs text-ink-2">
      {alerts > 0 && <li>{alerts === 1 ? "Triggered an alert of this incident" : `Triggered ${alerts} alerts of this incident`}</li>}
      {links.map((link) =>
        link.type === "investigation" ? (
          <li key={`${link.investigation_id}:${link.evidence_id}`}>
            <Link href={`/incidents/${incidentId}?${new URLSearchParams({ run: link.investigation_id, evidence: link.evidence_id })}`} className="font-medium text-accent hover:underline">
              Investigation {link.attempt}, evidence {link.evidence_id}
            </Link>
            {": "}
            {link.hypothesis && link.use !== "collected" ? `${USE[link.use]} hypothesis ${link.hypothesis.rank}, ${humanize(link.hypothesis.cause_category).toLowerCase()}` : "Read, but not cited by a hypothesis"}
          </li>
        ) : null
      )}
    </ul>
  );
}
