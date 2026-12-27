"use client";

import React, { Suspense, useEffect, useState } from "react";
import { useParams } from "next/navigation";
import { Download, FileJson, FileText } from "lucide-react";
import { TRANSITIONS, canLead, roleOf, isRecorded } from "@/lib/access";
import { ApiClientError, apiClient } from "@/lib/api-client";
import { useAuth } from "@/lib/auth-context";
import { useQueryState } from "@/lib/query";
import { toResourceError, useResource } from "@/lib/use-resource";
import type { EvidenceRegistryEntry, InvestigationRun } from "@/types/api";
import { AppShell } from "@/components/AppShell";
import { EmptyState } from "@/components/EmptyState";
import { ErrorState } from "@/components/ErrorState";
import { Chronology } from "@/components/incident/Chronology";
import { ConversationPanel } from "@/components/incident/ConversationPanel";
import { DecisionRail } from "@/components/incident/DecisionRail";
import { DeploymentsStrip } from "@/components/incident/DeploymentsStrip";
import { EvidenceDrawer } from "@/components/incident/EvidenceDrawer";
import { Findings } from "@/components/incident/Findings";
import { FollowUp } from "@/components/incident/FollowUp";
import { InfraEvents } from "@/components/incident/InfraEvents";
import { MemoryPanel } from "@/components/incident/MemoryPanel";
import { PostmortemPanel } from "@/components/incident/PostmortemPanel";
import { RunPanel, isActiveRun } from "@/components/incident/RunPanel";
import { Signals } from "@/components/incident/Signals";
import { SimilarIncidents } from "@/components/incident/SimilarIncidents";
import { SeverityBadge } from "@/components/SeverityBadge";
import { StatusBadge } from "@/components/StatusBadge";
import { TraceDrawer } from "@/components/telemetry/TraceDrawer";
import { Button, buttonClass } from "@/components/ui/Button";
import { Menu, menuItemClass } from "@/components/ui/Menu";
import { Panel } from "@/components/ui/Panel";
import { Skeleton } from "@/components/ui/Skeleton";
import { type TabItem, TabPanel, Tabs } from "@/components/ui/Tabs";
import { notify } from "@/components/ui/Toast";

type View = "investigation" | "signals" | "conversation" | "postmortem" | "timeline";

const TABS: Array<TabItem<View>> = [
  { id: "investigation", label: "Investigation" },
  { id: "signals", label: "Signals" },
  { id: "conversation", label: "Conversation" },
  { id: "postmortem", label: "Postmortem" },
  { id: "timeline", label: "Chronology" },
];

function newKey(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `inv-${Date.now()}`;
}

function IncidentDetail() {
  const incidentId = useParams<{ id: string }>().id;
  const { status, user, selectedProject } = useAuth();
  const [params, setParams] = useQueryState();
  const view = TABS.find((tab) => tab.id === params.get("view"))?.id ?? "investigation";

  const [selectedRun, setSelectedRun] = useState<string | null>(null);
  const [evidenceId, setEvidenceId] = useState<string | null>(null);
  const [extraEvidence, setExtraEvidence] = useState<EvidenceRegistryEntry[]>([]);
  const [traceId, setTraceId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [active, setActive] = useState(false);

  // A link to one piece of evidence may come from another page or from this one.
  const linkedRun = params.get("run");
  const linkedEvidence = params.get("evidence");
  useEffect(() => {
    if (linkedRun) setSelectedRun(linkedRun);
    if (linkedEvidence) setEvidenceId(linkedEvidence);
  }, [linkedRun, linkedEvidence]);

  const key = status === "authenticated" ? incidentId : null;
  const detail = useResource(
    key,
    async () => {
      const [incident, runs] = await Promise.all([
        apiClient.getIncident(incidentId),
        apiClient.listIncidentInvestigations(incidentId).catch((err: unknown) => {
          if (err instanceof ApiClientError && err.status === 404) return [] as InvestigationRun[];
          throw err;
        }),
      ]);
      setActive(isActiveRun(runs[0]));
      return { incident, runs };
    },
    { pollMs: active ? 2000 : null }
  );
  const reviews = useResource(key, () => apiClient.listIncidentReviews(incidentId));

  const incident = detail.data?.incident ?? null;
  const runs = detail.data?.runs ?? [];
  const latest = runs[0] ?? null;
  // Only the latest run arrives with findings; earlier attempts are fetched when chosen.
  const olderId = selectedRun && selectedRun !== latest?.id ? selectedRun : null;
  const older = useResource(olderId, () => apiClient.getInvestigation(olderId!));
  const run = olderId ? (older.data ?? runs.find((r) => r.id === olderId) ?? null) : latest;
  const result = run?.result ?? null;

  const lead = canLead(roleOf(selectedProject, user));
  const canInvestigate = incident !== null && !isRecorded(selectedProject) && !isActiveRun(latest) && (incident.state === "INVESTIGATING" || TRANSITIONS[incident.state].includes("INVESTIGATING"));

  const reload = async () => {
    await Promise.all([detail.reload(), reviews.reload()]);
  };

  const act = async (action: () => Promise<unknown>, done: string) => {
    setBusy(true);
    try {
      await action();
      notify(done);
      setSelectedRun(null);
      await reload();
    } catch (err) {
      notify(toResourceError(err).message, "critical");
    } finally {
      setBusy(false);
    }
  };
  const investigate = () => void act(() => apiClient.triggerInvestigation(incidentId, { idempotencyKey: newKey() }), "Investigation queued.");

  const exportReport = async (format: "markdown" | "json") => {
    try {
      const content = await apiClient.exportIncidentReport(incidentId, format);
      const url = URL.createObjectURL(new Blob([content], { type: format === "json" ? "application/json" : "text/markdown;charset=utf-8" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = `incident-${incidentId}.${format === "json" ? "json" : "md"}`;
      link.click();
      URL.revokeObjectURL(url);
      notify("Report downloaded.");
    } catch (err) {
      notify(toResourceError(err).message, "critical");
    }
  };

  return (
    <AppShell
      title={incident?.title ?? "Incident"}
      subtitle={
        incident ? (
          <span className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <SeverityBadge severity={incident.severity} />
            <StatusBadge status={incident.state} />
            <span className="font-mono text-xs">{incident.affected_services.join(", ")}</span>
          </span>
        ) : undefined
      }
      actions={
        incident ? (
          <>
            <Menu
              label="Export report"
              triggerClassName={buttonClass()}
              trigger={
                <>
                  <Download className="h-4 w-4" aria-hidden="true" />
                  Export
                </>
              }
            >
              {(close) =>
                (["markdown", "json"] as const).map((format) => {
                  const Icon = format === "json" ? FileJson : FileText;
                  return (
                    <button
                      key={format}
                      type="button"
                      className={menuItemClass}
                      onClick={() => {
                        close();
                        void exportReport(format);
                      }}
                    >
                      <Icon className="h-4 w-4" aria-hidden="true" />
                      {format === "json" ? "JSON, full record" : "Markdown report"}
                    </button>
                  );
                })
              }
            </Menu>
            {canInvestigate && (
              <Button variant={latest ? "secondary" : "primary"} disabled={busy} onClick={investigate}>
                {latest ? "Investigate again" : "Investigate"}
              </Button>
            )}
          </>
        ) : undefined
      }
    >
      {detail.error && !incident ? (
        <ErrorState title="Incident unavailable" {...detail.error} onRetry={() => void detail.reload()} />
      ) : !incident ? (
        <div role="status" className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_21rem]">
          <span className="sr-only">Loading incident</span>
          <Skeleton className="h-96" />
          <Skeleton className="h-72" />
        </div>
      ) : (
        <div className="space-y-4">
          <DeploymentsStrip incident={incident} />
          <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,1fr)_21rem]">
            <div className="min-w-0">
              <Tabs label="Incident views" idBase="incident" items={TABS} value={view} onChange={(next) => setParams({ view: next === "investigation" ? null : next })} />
              <TabPanel idBase="incident" id={view} key={view}>
                {view === "timeline" ? (
                  <Chronology incidentId={incident.id} version={incident.version} />
                ) : view === "signals" ? (
                  <Signals incident={incident} result={latest?.result ?? null} onTrace={setTraceId} />
                ) : view === "conversation" ? (
                  <ConversationPanel
                    incidentId={incident.id}
                    readOnly={isRecorded(selectedProject)}
                    onOpenEvidence={(id, entries) => {
                      if (entries && entries.length > 0) {
                        setExtraEvidence(
                          entries.map((e) => ({
                            local_id: e.evidence_id,
                            kind: e.kind,
                            source_ref: e.source_ref,
                            excerpt: e.excerpt,
                            content_hash: "—",
                          }))
                        );
                      }
                      setEvidenceId(id);
                    }}
                  />
                ) : view === "postmortem" ? (
                  <PostmortemPanel incidentId={incident.id} canLead={lead} />
                ) : !run ? (
                  <div className="space-y-4">
                    <Panel>
                      <EmptyState
                        title="Not investigated yet"
                        description="An investigation collects logs, traces and knowledge for the affected services, then proposes causes with citations."
                        action={
                          canInvestigate ? (
                            <Button variant="primary" disabled={busy} onClick={investigate}>
                              Start investigation
                            </Button>
                          ) : undefined
                        }
                      />
                    </Panel>
                    <InfraEvents incident={incident} />
                    <SimilarIncidents incident={incident} />
                  </div>
                ) : (
                  <div className="space-y-4">
                    <RunPanel
                      runs={runs}
                      run={run}
                      onSelect={setSelectedRun}
                      onCancel={(id) => void act(() => apiClient.cancelInvestigation(id), "Investigation cancelled.")}
                      onRetry={() => void act(() => apiClient.retryInvestigation(incidentId), "Investigation queued.")}
                      onOpenEvidence={setEvidenceId}
                      canRetry={canInvestigate}
                      busy={busy}
                    />
                    {older.error && <ErrorState title="Run unavailable" {...older.error} onRetry={() => void older.reload()} />}
                    {olderId && older.loading && <Skeleton className="h-60" />}
                    {result && <Findings result={result} onOpen={setEvidenceId} />}
                    {result && <FollowUp incidentId={incident.id} onOpen={setEvidenceId} />}
                    <SimilarIncidents incident={incident} />
                  </div>
                )}
              </TabPanel>
            </div>
            <div className="space-y-4">
              <DecisionRail incident={incident} canReview={Boolean(latest?.result)} reviews={reviews.data ?? []} canLead={lead} onChanged={() => void reload()} />
              <MemoryPanel incident={incident} hasReview={(reviews.data?.length ?? 0) > 0} canLead={lead} onRecorded={() => void reload()} />
            </div>
          </div>
        </div>
      )}

      {evidenceId && (result || extraEvidence.length > 0) && !traceId && (
        <EvidenceDrawer
          evidenceId={evidenceId}
          result={result}
          extraEntries={extraEvidence}
          onSelect={setEvidenceId}
          projectId={incident?.project_id}
          onTrace={setTraceId}
          onClose={() => {
            setEvidenceId(null);
            setExtraEvidence([]);
            if (params.get("evidence")) setParams({ evidence: null, run: null });
          }}
        />
      )}
      {traceId && incident && <TraceDrawer projectId={incident.project_id} traceId={traceId} onClose={() => setTraceId(null)} />}
    </AppShell>
  );
}

export default function IncidentDetailPage() {
  return (
    <Suspense>
      <IncidentDetail />
    </Suspense>
  );
}
