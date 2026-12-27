"use client";

import React from "react";
import Link from "next/link";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { humanize, shortId } from "@/lib/format";
import type { EvidenceRegistryEntry, InvestigationResponsePayload } from "@/types/api";
import { stripCitations } from "@/components/incident/citations";
import { eventHref } from "@/components/infrastructure/EventLinks";
import { Button, buttonClass } from "@/components/ui/Button";
import { CopyButton } from "@/components/ui/CopyButton";
import { Drawer } from "@/components/ui/Overlay";
import { Facts, Notice } from "@/components/ui/Panel";

export const traceIdIn = (excerpt: string): string | null => /trace_id=([0-9a-f]{32})/i.exec(excerpt)?.[1] ?? null;

export interface EvidenceDrawerProps {
  evidenceId: string;
  result: InvestigationResponsePayload | null;
  extraEntries?: EvidenceRegistryEntry[];
  projectId?: string;
  onSelect: (id: string) => void;
  onTrace: (traceId: string) => void;
  onClose: () => void;
}

export function EvidenceDrawer({
  evidenceId,
  result,
  extraEntries = [],
  projectId,
  onSelect,
  onTrace,
  onClose,
}: EvidenceDrawerProps) {
  const baseRegistry = result?.evidence_registry ?? [];
  const seen = new Set(baseRegistry.map((entry) => entry.local_id));
  const registry = [
    ...baseRegistry,
    ...extraEntries.filter((entry) => !seen.has(entry.local_id)),
  ];
  const index = registry.findIndex((entry) => entry.local_id === evidenceId);
  const entry: EvidenceRegistryEntry | undefined = registry[index];
  const trace = entry ? traceIdIn(entry.excerpt) : null;

  const event = projectId && entry?.source_ref.startsWith("infra:") ? entry.source_ref.slice(6) : null;

  const uses = result
    ? [
        ...result.observations
          .filter((o) => o.evidence_ids.includes(evidenceId))
          .map((o) => ({ role: "Cited by observation", text: o.statement })),
        ...result.hypotheses
          .filter((h) => h.supporting_evidence.includes(evidenceId))
          .map((h) => ({ role: `Supports hypothesis ${h.rank}`, text: h.summary })),
        ...result.hypotheses
          .filter((h) => h.contradicting_evidence.includes(evidenceId))
          .map((h) => ({ role: `Contradicts hypothesis ${h.rank}`, text: h.summary })),
      ]
    : [];

  return (
    <Drawer
      title={`Evidence ${evidenceId}`}
      description={entry ? humanize(entry.kind) : undefined}
      onClose={onClose}
      footer={
        registry.length > 1 && index >= 0 ? (
          <>
            <Button disabled={index === 0} onClick={() => onSelect(registry[index - 1]!.local_id)}>
              <ChevronLeft className="h-4 w-4" aria-hidden="true" />
              Previous
            </Button>
            <Button disabled={index === registry.length - 1} onClick={() => onSelect(registry[index + 1]!.local_id)}>
              Next
              <ChevronRight className="h-4 w-4" aria-hidden="true" />
            </Button>
          </>
        ) : undefined
      }
    >
      {!entry ? (
        <Notice tone="warning" title="Excerpt not available">
          The model cited {evidenceId}, but the run did not record an entry with that ID. Treat statements that rely on it as unsupported.
        </Notice>
      ) : (
        <div className="space-y-5">
          <pre className="whitespace-pre-wrap break-words rounded border border-line bg-sunken p-3 font-mono text-xs leading-5 text-ink">{entry.excerpt}</pre>
          {trace && (
            <Button onClick={() => onTrace(trace)} size="sm">
              Open trace {shortId(trace)}
            </Button>
          )}
          {event && (
            <Link href={eventHref(projectId!, event)} className={buttonClass("secondary", "sm")}>
              Open infrastructure event
            </Link>
          )}
          <Facts
            className="grid-cols-1"
            items={[
              {
                label: "Source",
                mono: true,
                value: (
                  <span className="inline-flex items-center gap-1">
                    {entry.source_ref}
                    <CopyButton value={entry.source_ref} label="Copy source reference" />
                  </span>
                ),
              },
              ...(entry.kind === "knowledge_chunk" && entry.source_revision ? [{ label: "Knowledge revision", value: entry.source_revision, mono: true }] : []),
              { label: "Content hash", value: entry.content_hash, mono: true },
            ]}
          />
          <section>
            <h3 className="mb-2 text-sm font-semibold text-ink">Where it is used</h3>
            {uses.length === 0 ? (
              <p className="text-sm text-ink-3">Collected for this run but not cited in the findings.</p>
            ) : (
              <ul className="space-y-2.5">
                {uses.map((use) => (
                  <li key={use.role + use.text} className="text-sm">
                    <span className="block text-xs text-ink-3">{use.role}</span>
                    <span className="text-ink-2">{stripCitations(use.text)}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      )}
    </Drawer>
  );
}
