"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import {
  ArrowLeft,
  CheckCircle2,
  Download,
  FileText,
  Loader2,
  MessageSquare,
  Play,
  RefreshCw,
  RotateCcw,
  Square,
  X,
} from "lucide-react";
import { ApiClientError, apiClient } from "@/lib/api-client";
import { useAuth } from "@/lib/auth-context";
import type {
  EvidenceRegistryEntry,
  FollowUpQuestionResponse,
  Incident,
  IncidentState,
  InvestigationRun,
  ReviewDecisionType,
} from "@/types/api";
import { AppShell } from "@/components/AppShell";
import { EmptyState } from "@/components/EmptyState";
import { ErrorState } from "@/components/ErrorState";
import { LoadingState } from "@/components/LoadingState";
import { SeverityBadge } from "@/components/SeverityBadge";
import { StatusBadge } from "@/components/StatusBadge";

const LEAD_ROLES = new Set(["admin", "incident_lead"]);
const POLL_INTERVAL_MS = 2000;

function isActiveInvestigationStatus(status?: string | null): boolean {
  return status === "QUEUED" || status === "RUNNING";
}

function formatTimestamp(value?: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString();
}

export default function IncidentDetailPage() {
  const params = useParams<{ id: string }>();
  const incidentId = params?.id ? decodeURIComponent(params.id) : "";
  const { status: authStatus, user, selectedProject } = useAuth();

  const [incident, setIncident] = useState<Incident | null>(null);
  const [runs, setRuns] = useState<InvestigationRun[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<{
    message: string;
    code?: string;
    correlationId?: string;
  } | null>(null);

  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  // Evidence citation drawer
  const [selectedEvidence, setSelectedEvidence] = useState<EvidenceRegistryEntry | null>(null);

  // Lead review & state transition
  const [reviewDecision, setReviewDecision] = useState<ReviewDecisionType>("accept");
  const [reviewReason, setReviewReason] = useState("");
  const [revisedSummary, setRevisedSummary] = useState("");
  const [reviewSuccess, setReviewSuccess] = useState<string | null>(null);

  const [targetState, setTargetState] = useState<IncidentState>("RESOLVED");
  const [stateReason, setStateReason] = useState("");

  // Follow-up Q&A
  const [question, setQuestion] = useState("");
  const [qaLoading, setQaLoading] = useState(false);
  const [qaError, setQaError] = useState<string | null>(null);
  const [qaHistory, setQaHistory] = useState<
    Array<{ question: string; response: FollowUpQuestionResponse }>
  >([]);

  const effectiveRole = (selectedProject?.role ?? user?.role ?? "").toLowerCase();
  const isLeadOrAdmin = LEAD_ROLES.has(effectiveRole);

  const loadData = useCallback(async () => {
    if (!incidentId) return;
    setLoading(true);
    setError(null);
    try {
      const [inc, invRuns] = await Promise.all([
        apiClient.getIncident(incidentId),
        apiClient.listIncidentInvestigations(incidentId).catch((err) => {
          if (err instanceof ApiClientError && err.status === 404) {
            return [];
          }
          throw err;
        }),
      ]);
      setIncident(inc);
      setRuns(invRuns);
    } catch (err) {
      if (err instanceof ApiClientError) {
        setError({
          message: err.message,
          code: err.code,
          correlationId: err.correlationId,
        });
      } else {
        setError({
          message: err instanceof Error ? err.message : "Failed to load incident.",
        });
      }
    } finally {
      setLoading(false);
    }
  }, [incidentId]);

  useEffect(() => {
    if (authStatus === "authenticated" && incidentId) {
      void loadData();
    }
  }, [authStatus, incidentId, loadData]);

  const latestRun = runs[0] ?? null;
  const isPolling = isActiveInvestigationStatus(latestRun?.status);

  // 2s polling while QUEUED or RUNNING
  useEffect(() => {
    if (authStatus !== "authenticated" || !incidentId || !isPolling) {
      return;
    }

    const timer = setInterval(() => {
      void Promise.all([
        apiClient.getIncident(incidentId),
        apiClient.listIncidentInvestigations(incidentId).catch(() => runs),
      ])
        .then(([inc, invRuns]) => {
          setIncident(inc);
          setRuns(invRuns);
        })
        .catch(() => {
          // Keep polling on transient read errors
        });
    }, POLL_INTERVAL_MS);

    return () => clearInterval(timer);
  }, [authStatus, incidentId, isPolling, runs]);

  const evidenceMap = useMemo(() => {
    const map = new Map<string, EvidenceRegistryEntry>();
    const entries = latestRun?.result?.evidence_registry ?? [];
    for (const entry of entries) {
      map.set(entry.local_id, entry);
    }
    return map;
  }, [latestRun]);

  const handleOpenCitation = (evidenceId: string) => {
    const found = evidenceMap.get(evidenceId);
    if (found) {
      setSelectedEvidence(found);
    } else {
      setSelectedEvidence({
        local_id: evidenceId,
        kind: "log_event",
        source_ref: "unavailable",
        excerpt: `Evidence entry ${evidenceId} was referenced, but no excerpt was included in the evidence registry.`,
        content_hash: "unavailable",
      });
    }
  };

  const handleTriggerInvestigation = async () => {
    if (!incident) return;
    setActionBusy("trigger");
    setActionError(null);
    try {
      const idempotencyKey =
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `inv-${Date.now()}`;
      await apiClient.triggerInvestigation(incident.id, { idempotencyKey });
      await loadData();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Failed to trigger investigation.");
    } finally {
      setActionBusy(null);
    }
  };

  const handleCancelInvestigation = async (runId: string) => {
    setActionBusy("cancel");
    setActionError(null);
    try {
      await apiClient.cancelInvestigation(runId);
      await loadData();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Failed to cancel investigation.");
    } finally {
      setActionBusy(null);
    }
  };

  const handleRetryInvestigation = async (runId: string) => {
    setActionBusy("retry");
    setActionError(null);
    try {
      await apiClient.retryInvestigation(runId);
      await loadData();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Failed to retry investigation.");
    } finally {
      setActionBusy(null);
    }
  };

  const handleSubmitReview = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!incident) return;
    if (reviewReason.trim().length < 3) {
      setActionError("Review reason must be at least 3 characters.");
      return;
    }
    setActionBusy("review");
    setActionError(null);
    setReviewSuccess(null);
    try {
      await apiClient.createIncidentReview(incident.id, {
        decision: reviewDecision,
        reason: reviewReason.trim(),
        revised_summary: revisedSummary.trim() || undefined,
        expected_version: incident.version,
      });
      setReviewReason("");
      setRevisedSummary("");
      setReviewSuccess(`Review decision (${reviewDecision}) recorded.`);
      await loadData();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Failed to submit review.");
    } finally {
      setActionBusy(null);
    }
  };

  const handleTransitionState = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!incident) return;
    setActionBusy("transition");
    setActionError(null);
    try {
      const updated = await apiClient.transitionIncidentState(incident.id, {
        state: targetState,
        expected_version: incident.version,
        reason: stateReason.trim() || undefined,
      });
      setIncident(updated);
      setStateReason("");
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Failed to transition state.");
    } finally {
      setActionBusy(null);
    }
  };

  const handleExportReport = async (format: "markdown" | "json") => {
    if (!incident) return;
    setActionBusy(`export-${format}`);
    setActionError(null);
    try {
      const content = await apiClient.exportIncidentReport(incident.id, format);
      const blob = new Blob([content], {
        type: format === "json" ? "application/json" : "text/markdown;charset=utf-8",
      });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `incident-${incident.id}.${format === "json" ? "json" : "md"}`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : `Failed to export ${format} report.`);
    } finally {
      setActionBusy(null);
    }
  };

  const handleAskQuestion = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!incident || !question.trim()) return;
    const q = question.trim();
    setQaLoading(true);
    setQaError(null);
    try {
      const response = await apiClient.askIncidentQuestion(incident.id, q);
      setQaHistory((prev) => [...prev, { question: q, response }]);
      setQuestion("");
    } catch (err) {
      setQaError(err instanceof Error ? err.message : "Follow-up Q&A failed.");
    } finally {
      setQaLoading(false);
    }
  };

  const result = latestRun?.result ?? null;

  return (
    <AppShell
      title={incident ? incident.title : "Incident Detail"}
      subtitle={incident ? `Incident ${incident.id} • v${incident.version}` : "Inspect investigation and review status"}
    >
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <Link
          href="/incidents"
          className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-700 hover:text-slate-950"
        >
          <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
          Back to incidents
        </Link>
        {incident && (
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={actionBusy !== null}
              onClick={() => void handleExportReport("markdown")}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-100 disabled:opacity-50"
            >
              <FileText className="h-3.5 w-3.5" aria-hidden="true" />
              Export Markdown
            </button>
            <button
              type="button"
              disabled={actionBusy !== null}
              onClick={() => void handleExportReport("json")}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-100 disabled:opacity-50"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              Export JSON
            </button>
            <button
              type="button"
              onClick={() => void loadData()}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-100"
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              Refresh
            </button>
          </div>
        )}
      </div>

      {loading ? (
        <LoadingState
          label="Loading incident details"
          description="Fetching incident state, investigation runs, and evidence registry."
        />
      ) : error ? (
        <ErrorState
          title="Failed to load incident"
          message={error.message}
          code={error.code}
          correlationId={error.correlationId}
          onRetry={() => void loadData()}
        />
      ) : !incident ? (
        <EmptyState title="Incident not found" description="No incident matched this identifier." />
      ) : (
        <div className="space-y-6">
          {actionError && <ErrorState title="Action failed" message={actionError} />}

          {/* Incident Summary Card */}
          <section
            aria-labelledby="incident-summary-heading"
            className="rounded-lg border border-slate-200 bg-white p-5"
          >
            <h2 id="incident-summary-heading" className="sr-only">
              Incident Summary
            </h2>
            <dl className="grid grid-cols-1 gap-4 text-xs sm:grid-cols-2 lg:grid-cols-4">
              <div>
                <dt className="font-semibold text-slate-600">State</dt>
                <dd className="mt-1">
                  <StatusBadge status={incident.state} />
                </dd>
              </div>
              <div>
                <dt className="font-semibold text-slate-600">Severity</dt>
                <dd className="mt-1">
                  <SeverityBadge severity={incident.severity} />
                </dd>
              </div>
              <div>
                <dt className="font-semibold text-slate-600">Affected Services</dt>
                <dd className="mt-1 font-mono text-slate-900">
                  {incident.affected_services.join(", ") || "—"}
                </dd>
              </div>
              <div>
                <dt className="font-semibold text-slate-600">Occurrences</dt>
                <dd className="mt-1 font-mono text-slate-900">
                  {incident.occurrence_count} (origin: {incident.origin})
                </dd>
              </div>
              <div>
                <dt className="font-semibold text-slate-600">Opened At</dt>
                <dd className="mt-1 font-mono text-slate-900">
                  {formatTimestamp(incident.opened_at)}
                </dd>
              </div>
              <div>
                <dt className="font-semibold text-slate-600">Last Seen</dt>
                <dd className="mt-1 font-mono text-slate-900">
                  {formatTimestamp(incident.last_seen_at)}
                </dd>
              </div>
              <div>
                <dt className="font-semibold text-slate-600">Resolved At</dt>
                <dd className="mt-1 font-mono text-slate-900">
                  {formatTimestamp(incident.resolved_at)}
                </dd>
              </div>
              <div>
                <dt className="font-semibold text-slate-600">Fingerprint</dt>
                <dd className="mt-1 break-all font-mono text-slate-900">{incident.fingerprint}</dd>
              </div>
            </dl>
          </section>

          {/* Investigation Control & Polling Progress */}
          <section
            aria-labelledby="investigation-heading"
            className="rounded-lg border border-slate-200 bg-white p-5 space-y-4"
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <h2 id="investigation-heading" className="text-base font-semibold text-slate-950">
                  AI Investigation
                </h2>
                {latestRun && <StatusBadge status={latestRun.status} />}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {!isPolling && (
                  <button
                    type="button"
                    disabled={actionBusy !== null}
                    onClick={() => void handleTriggerInvestigation()}
                    className="inline-flex items-center gap-1.5 rounded-md bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
                  >
                    <Play className="h-3.5 w-3.5" aria-hidden="true" />
                    {actionBusy === "trigger"
                      ? "Starting..."
                      : latestRun
                        ? "Re-run Investigation"
                        : "Run Investigation"}
                  </button>
                )}
                {latestRun && isPolling && (
                  <button
                    type="button"
                    disabled={actionBusy !== null}
                    onClick={() => void handleCancelInvestigation(latestRun.id)}
                    className="inline-flex items-center gap-1.5 rounded-md bg-red-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-red-800 disabled:opacity-50"
                  >
                    <Square className="h-3.5 w-3.5" aria-hidden="true" />
                    {actionBusy === "cancel" ? "Cancelling..." : "Cancel Investigation"}
                  </button>
                )}
                {latestRun &&
                  (latestRun.status === "FAILED" || latestRun.status === "CANCELLED") && (
                    <button
                      type="button"
                      disabled={actionBusy !== null}
                      onClick={() => void handleRetryInvestigation(latestRun.id)}
                      className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-100 disabled:opacity-50"
                    >
                      <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                      {actionBusy === "retry" ? "Retrying..." : "Retry"}
                    </button>
                  )}
              </div>
            </div>

            {isPolling && latestRun && (
              <div
                role="status"
                aria-live="polite"
                className="flex items-center gap-3 rounded-md border border-blue-200 bg-blue-50 p-3 text-xs text-blue-950"
              >
                <Loader2 className="h-4 w-4 animate-spin text-blue-700" aria-hidden="true" />
                <div>
                  <p className="font-semibold">
                    Investigation {latestRun.status} — polling every 2s
                  </p>
                  <p className="mt-0.5 text-blue-800">
                    Run ID: <span className="font-mono">{latestRun.id}</span>
                    {latestRun.current_stage ? ` • Stage: ${latestRun.current_stage}` : ""}
                  </p>
                </div>
              </div>
            )}

            {latestRun?.error_message && (
              <ErrorState title="Investigation run error" message={latestRun.error_message} />
            )}

            {!latestRun ? (
              <EmptyState
                title="No investigation runs yet"
                description="Trigger an investigation to gather logs, traces, and runbook evidence for this incident."
              />
            ) : !result ? (
              !isPolling && (
                <EmptyState
                  title="No investigation output available"
                  description="The latest run did not produce a structured investigation payload."
                />
              )
            ) : (
              <div className="space-y-5">
                {/* Model & Limitations */}
                <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700">
                  <span>
                    Model: <strong className="font-mono">{result.model.id}</strong> (prompt{" "}
                    <span className="font-mono">{result.model.prompt_version}</span>
                    {result.model.provider_mode ? `, mode: ${result.model.provider_mode}` : ""})
                  </span>
                  {result.model.langfuse_trace_id && (
                    <span className="font-mono text-slate-500">
                      langfuse: {result.model.langfuse_trace_id}
                    </span>
                  )}
                </div>

                {/* Observations */}
                {result.observations.length > 0 && (
                  <div className="space-y-2">
                    <h3 className="text-sm font-semibold text-slate-900">Key Observations</h3>
                    <ul className="space-y-2">
                      {result.observations.map((obs, idx) => (
                        <li
                          key={idx}
                          className="rounded border border-slate-200 bg-slate-50 p-3 text-xs text-slate-800"
                        >
                          <p>{obs.statement}</p>
                          {obs.evidence_ids.length > 0 && (
                            <div className="mt-2 flex flex-wrap gap-1.5">
                              {obs.evidence_ids.map((eid) => (
                                <button
                                  key={eid}
                                  type="button"
                                  onClick={() => handleOpenCitation(eid)}
                                  className="rounded border border-blue-300 bg-blue-50 px-2 py-0.5 font-mono text-[11px] font-semibold text-blue-900 hover:bg-blue-100"
                                >
                                  {eid}
                                </button>
                              ))}
                            </div>
                          )}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {/* Ranked Hypotheses */}
                <div className="space-y-2">
                  <h3 className="text-sm font-semibold text-slate-900">Ranked Hypotheses</h3>
                  {result.hypotheses.length === 0 ? (
                    <EmptyState
                      title="No hypotheses generated"
                      description="Insufficient or inconclusive evidence to rank root-cause hypotheses."
                    />
                  ) : (
                    <div className="space-y-3">
                      {result.hypotheses
                        .slice()
                        .sort((a, b) => a.rank - b.rank)
                        .map((hyp) => (
                          <article
                            key={hyp.rank}
                            className="rounded-lg border border-slate-200 bg-white p-4 space-y-2"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="rounded bg-slate-900 px-2 py-0.5 font-mono text-xs font-semibold text-white">
                                  #{hyp.rank}
                                </span>
                                <span className="text-sm font-semibold text-slate-950">
                                  {hyp.cause_category}
                                </span>
                                <span className="font-mono text-xs text-slate-600">
                                  ({hyp.affected_service})
                                </span>
                              </div>
                              <StatusBadge status={hyp.confidence} />
                            </div>
                            <p className="text-sm text-slate-800">{hyp.summary}</p>
                            {hyp.supporting_evidence.length > 0 && (
                              <div className="flex flex-wrap items-center gap-1.5 text-xs">
                                <span className="font-medium text-slate-600">Supporting:</span>
                                {hyp.supporting_evidence.map((eid) => (
                                  <button
                                    key={eid}
                                    type="button"
                                    onClick={() => handleOpenCitation(eid)}
                                    className="rounded border border-blue-300 bg-blue-50 px-2 py-0.5 font-mono text-[11px] font-semibold text-blue-900 hover:bg-blue-100"
                                  >
                                    {eid}
                                  </button>
                                ))}
                              </div>
                            )}
                            {hyp.contradicting_evidence.length > 0 && (
                              <div className="flex flex-wrap items-center gap-1.5 text-xs">
                                <span className="font-medium text-slate-600">Contradicting:</span>
                                {hyp.contradicting_evidence.map((eid) => (
                                  <button
                                    key={eid}
                                    type="button"
                                    onClick={() => handleOpenCitation(eid)}
                                    className="rounded border border-amber-300 bg-amber-50 px-2 py-0.5 font-mono text-[11px] font-semibold text-amber-900 hover:bg-amber-100"
                                  >
                                    {eid}
                                  </button>
                                ))}
                              </div>
                            )}
                            {hyp.limitations && (
                              <p className="text-xs text-slate-600">
                                <strong>Limitations:</strong> {hyp.limitations}
                              </p>
                            )}
                            {hyp.verification_steps.length > 0 && (
                              <div className="text-xs text-slate-700">
                                <p className="font-semibold">Verification Steps:</p>
                                <ul className="mt-1 list-disc pl-5 space-y-0.5">
                                  {hyp.verification_steps.map((step, i) => (
                                    <li key={i}>{step}</li>
                                  ))}
                                </ul>
                              </div>
                            )}
                          </article>
                        ))}
                    </div>
                  )}
                </div>

                {/* Recommended Actions & Limitations */}
                {result.recommended_actions.length > 0 && (
                  <div className="space-y-2">
                    <h3 className="text-sm font-semibold text-slate-900">Recommended Actions</h3>
                    <ul className="space-y-1.5 text-xs">
                      {result.recommended_actions.map((act, i) => (
                        <li
                          key={i}
                          className="flex items-center justify-between gap-2 rounded border border-slate-200 bg-slate-50 px-3 py-2"
                        >
                          <span className="text-slate-900">{act.action}</span>
                          <span className="shrink-0 rounded border border-amber-300 bg-amber-50 px-2 py-0.5 font-semibold text-amber-900">
                            Requires Lead Review
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {result.limitations.length > 0 && (
                  <div className="rounded border border-amber-200 bg-amber-50 p-3 text-xs text-amber-950">
                    <p className="font-semibold">Investigation Limitations</p>
                    <ul className="mt-1 list-disc pl-5 space-y-0.5">
                      {result.limitations.map((lim, i) => (
                        <li key={i}>{lim}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}
          </section>

          {/* Evidence Citation Excerpt Modal/Panel */}
          {selectedEvidence && (
            <section
              aria-label="Evidence citation excerpt"
              className="rounded-lg border-2 border-blue-400 bg-white p-4 shadow-sm"
            >
              <div className="flex items-start justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-slate-950">
                    Evidence {selectedEvidence.local_id} ({selectedEvidence.kind})
                  </h3>
                  <p className="mt-0.5 font-mono text-xs text-slate-600">
                    ref: {selectedEvidence.source_ref}
                    {selectedEvidence.source_revision
                      ? ` • rev: ${selectedEvidence.source_revision}`
                      : ""}
                    {` • hash: ${selectedEvidence.content_hash}`}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setSelectedEvidence(null)}
                  aria-label="Close evidence excerpt"
                  className="rounded p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-900"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              <pre className="mt-3 max-h-72 overflow-auto whitespace-pre-wrap rounded border border-slate-200 bg-slate-50 p-3 font-mono text-xs text-slate-900">
                {selectedEvidence.excerpt}
              </pre>
            </section>
          )}

          {/* Lead-Only Review & Resolution Controls */}
          <section
            aria-labelledby="review-resolution-heading"
            className="rounded-lg border border-slate-200 bg-white p-5 space-y-4"
          >
            <h2 id="review-resolution-heading" className="text-base font-semibold text-slate-950">
              Lead Review &amp; Resolution
            </h2>

            {!isLeadOrAdmin ? (
              <p className="rounded border border-slate-200 bg-slate-50 p-3 text-xs text-slate-700">
                Read-only view: <strong>admin</strong> or <strong>incident_lead</strong> role is
                required to submit review decisions or transition incident state.
              </p>
            ) : (
              <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
                <form onSubmit={(e) => void handleSubmitReview(e)} className="space-y-3">
                  <h3 className="text-sm font-semibold text-slate-900">Submit Review Decision</h3>
                  {reviewSuccess && (
                    <div className="flex items-center gap-2 rounded border border-emerald-300 bg-emerald-50 p-2.5 text-xs text-emerald-900">
                      <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
                      <span>{reviewSuccess}</span>
                    </div>
                  )}
                  <div>
                    <label
                      htmlFor="review-decision"
                      className="block text-xs font-medium text-slate-700"
                    >
                      Decision
                    </label>
                    <select
                      id="review-decision"
                      value={reviewDecision}
                      onChange={(e) => setReviewDecision(e.target.value as ReviewDecisionType)}
                      className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900"
                    >
                      <option value="accept">Accept</option>
                      <option value="modify">Modify</option>
                      <option value="reject">Reject</option>
                    </select>
                  </div>
                  <div>
                    <label
                      htmlFor="review-reason"
                      className="block text-xs font-medium text-slate-700"
                    >
                      Reason
                    </label>
                    <textarea
                      id="review-reason"
                      rows={2}
                      required
                      value={reviewReason}
                      onChange={(e) => setReviewReason(e.target.value)}
                      placeholder="Explain your review decision..."
                      className="mt-1 w-full rounded-md border border-slate-300 px-2.5 py-1.5 text-sm text-slate-900"
                    />
                  </div>
                  {reviewDecision === "modify" && (
                    <div>
                      <label
                        htmlFor="review-revised"
                        className="block text-xs font-medium text-slate-700"
                      >
                        Revised Summary
                      </label>
                      <textarea
                        id="review-revised"
                        rows={2}
                        value={revisedSummary}
                        onChange={(e) => setRevisedSummary(e.target.value)}
                        className="mt-1 w-full rounded-md border border-slate-300 px-2.5 py-1.5 text-sm text-slate-900"
                      />
                    </div>
                  )}
                  <button
                    type="submit"
                    disabled={actionBusy !== null}
                    className="rounded-md bg-slate-900 px-4 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
                  >
                    {actionBusy === "review" ? "Submitting..." : "Submit Review"}
                  </button>
                </form>

                <form onSubmit={(e) => void handleTransitionState(e)} className="space-y-3">
                  <h3 className="text-sm font-semibold text-slate-900">
                    Transition Incident State
                  </h3>
                  <div>
                    <label
                      htmlFor="transition-state"
                      className="block text-xs font-medium text-slate-700"
                    >
                      Target State
                    </label>
                    <select
                      id="transition-state"
                      value={targetState}
                      onChange={(e) => setTargetState(e.target.value as IncidentState)}
                      className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900"
                    >
                      <option value="MITIGATING">MITIGATING</option>
                      <option value="RESOLVED">RESOLVED</option>
                      <option value="DISMISSED">DISMISSED</option>
                    </select>
                  </div>
                  <div>
                    <label
                      htmlFor="transition-reason"
                      className="block text-xs font-medium text-slate-700"
                    >
                      Resolution / Transition Note
                    </label>
                    <textarea
                      id="transition-reason"
                      rows={2}
                      value={stateReason}
                      onChange={(e) => setStateReason(e.target.value)}
                      placeholder="e.g. Fault cleared and payment service recovered."
                      className="mt-1 w-full rounded-md border border-slate-300 px-2.5 py-1.5 text-sm text-slate-900"
                    />
                  </div>
                  <button
                    type="submit"
                    disabled={actionBusy !== null}
                    className="rounded-md bg-emerald-700 px-4 py-1.5 text-xs font-semibold text-white hover:bg-emerald-800 disabled:opacity-50"
                  >
                    {actionBusy === "transition" ? "Updating..." : "Update State"}
                  </button>
                </form>
              </div>
            )}
          </section>

          {/* Grounded Follow-up Q&A */}
          <section
            aria-labelledby="qa-heading"
            className="rounded-lg border border-slate-200 bg-white p-5 space-y-4"
          >
            <h2
              id="qa-heading"
              className="flex items-center gap-2 text-base font-semibold text-slate-950"
            >
              <MessageSquare className="h-4 w-4 text-slate-700" aria-hidden="true" />
              <span>Grounded Follow-up Q&amp;A</span>
            </h2>

            <form onSubmit={(e) => void handleAskQuestion(e)} className="flex flex-col gap-2 sm:flex-row">
              <label htmlFor="qa-input" className="sr-only">
                Ask a follow-up question
              </label>
              <input
                id="qa-input"
                type="text"
                value={question}
                onChange={(e) => setQuestion(e.target.value)}
                placeholder="Ask a follow-up question grounded in this incident's evidence..."
                className="flex-1 rounded-md border border-slate-300 px-3 py-1.5 text-sm text-slate-900"
              />
              <button
                type="submit"
                disabled={qaLoading || !question.trim()}
                className="rounded-md bg-slate-900 px-4 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
              >
                {qaLoading ? "Asking..." : "Ask"}
              </button>
            </form>

            {qaError && <ErrorState title="Q&A failed" message={qaError} />}

            {qaHistory.length > 0 && (
              <div className="space-y-3">
                {qaHistory.map((item, idx) => {
                  const refs = item.response.citations ?? item.response.evidence_ids ?? [];
                  return (
                    <div
                      key={idx}
                      className="rounded border border-slate-200 bg-slate-50 p-3 text-xs space-y-2"
                    >
                      <p className="font-semibold text-slate-900">Q: {item.question}</p>
                      <p className="text-slate-800">{item.response.answer}</p>
                      {refs.length > 0 && (
                        <div className="flex flex-wrap gap-1.5">
                          {refs.map((eid) => (
                            <button
                              key={eid}
                              type="button"
                              onClick={() => handleOpenCitation(eid)}
                              className="rounded border border-blue-300 bg-blue-50 px-2 py-0.5 font-mono text-[11px] font-semibold text-blue-900 hover:bg-blue-100"
                            >
                              {eid}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      )}
    </AppShell>
  );
}
