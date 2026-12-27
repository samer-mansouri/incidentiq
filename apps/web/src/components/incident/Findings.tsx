"use client";

import React from "react";
import { ArrowRight, Ban, CheckCircle2, HelpCircle, XCircle } from "lucide-react";
import { formatNumber, formatUsd, humanize } from "@/lib/format";
import type {
  CausalGraph,
  CausalNodeRole,
  InvestigationHypothesis,
  InvestigationRecommendedAction,
  InvestigationResponsePayload,
} from "@/types/api";
import { CitationList, stripCitations } from "@/components/incident/citations";
import { ConfidenceBadge, StatusBadge } from "@/components/StatusBadge";
import { Facts, Notice, Panel } from "@/components/ui/Panel";
import { cx } from "@/components/ui/cx";

const ROLE_LABELS: Record<CausalNodeRole, string> = {
  origin: "Origin",
  downstream_failure: "Downstream failure",
  upstream_symptom: "Upstream symptom",
  secondary: "Secondary",
  unrelated: "Unrelated",
};

const ROLE_TONES: Record<CausalNodeRole, string> = {
  origin: "border-critical bg-critical-soft text-critical",
  downstream_failure: "border-serious bg-serious-soft text-serious",
  upstream_symptom: "border-warning bg-warning-soft text-warning",
  secondary: "border-info bg-info-soft text-info",
  unrelated: "border-line bg-sunken text-ink-3",
};

function CausalPath({ graph }: { graph: CausalGraph }) {
  if (graph.nodes.length === 0) return null;
  const order: CausalNodeRole[] = [
    "origin",
    "downstream_failure",
    "upstream_symptom",
    "secondary",
    "unrelated",
  ];
  const sorted = [...graph.nodes].sort(
    (a, b) => order.indexOf(a.role) - order.indexOf(b.role) || a.id.localeCompare(b.id)
  );
  return (
    <Panel
      title="Causal path"
      description="Inferred origin, propagation, and symptoms from the investigation graph"
    >
      <div className="space-y-4">
        <ol className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3" aria-label="Causal path nodes">
          {sorted.map((node) => (
            <li
              key={node.id}
              className="rounded border border-line bg-sunken/50 p-3 text-sm"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-mono font-semibold text-ink">{node.id}</span>
                <span
                  className={cx(
                    "rounded-sm border px-1.5 py-0.5 text-2xs font-medium",
                    ROLE_TONES[node.role]
                  )}
                >
                  {ROLE_LABELS[node.role]}
                </span>
              </div>
              <p className="mt-1 text-2xs text-ink-3">{humanize(node.kind)}</p>
              {node.reasons && node.reasons.length > 0 && (
                <ul className="mt-1.5 list-disc space-y-0.5 pl-4 text-xs text-ink-2">
                  {node.reasons.slice(0, 3).map((r) => (
                    <li key={r}>{r}</li>
                  ))}
                </ul>
              )}
            </li>
          ))}
        </ol>
        {graph.edges.length > 0 && (
          <div>
            <h3 className="eyebrow mb-1.5">Propagation links</h3>
            <ul className="flex flex-wrap gap-2 text-xs">
              {graph.edges.map((edge) => (
                <li
                  key={`${edge.from}>${edge.to}`}
                  className={cx(
                    "inline-flex items-center gap-1.5 rounded border px-2 py-1 font-mono text-ink-2",
                    edge.basis === "declared" ? "border-dashed border-line-strong" : "border-line bg-surface"
                  )}
                >
                  <span>{edge.from}</span>
                  <ArrowRight className="h-3 w-3 text-ink-3" aria-hidden="true" />
                  <span>{edge.to}</span>
                  <span className="text-2xs text-ink-3">
                    {edge.basis === "declared" ? "(declared)" : edge.errors ? `(${edge.errors} err)` : "(trace)"}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </Panel>
  );
}

function Hypothesis({
  hypothesis,
  onOpen,
}: {
  hypothesis: InvestigationHypothesis;
  onOpen: (id: string) => void;
}) {
  const rejected = hypothesis.state === "rejected";
  const missing = hypothesis.missing_evidence ?? [];
  const uncertainties = hypothesis.uncertainties ?? [];
  const checks = hypothesis.support_checks ?? [];

  return (
    <li
      data-hypothesis-state={hypothesis.state ?? "unspecified"}
      className={cx(
        "inferred p-4",
        rejected && "opacity-75 bg-sunken/50",
        hypothesis.state === "leading" && "border-accent"
      )}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="num text-xs font-semibold text-ink-3">
          Hypothesis {hypothesis.rank}
        </span>
        {hypothesis.state && <StatusBadge status={hypothesis.state} />}
        <ConfidenceBadge level={hypothesis.confidence} />
        <span className="ml-auto flex flex-wrap gap-x-3 text-xs text-ink-3">
          <span className="font-mono">{hypothesis.cause_category}</span>
          <span>{hypothesis.affected_service}</span>
        </span>
      </div>
      <p
        className={cx(
          "mt-2 max-w-prose text-md font-medium leading-6 text-ink",
          rejected && "line-through decoration-ink-3"
        )}
      >
        {rejected && (
          <Ban className="mr-1.5 inline h-4 w-4 text-critical" aria-hidden="true" />
        )}
        {stripCitations(hypothesis.summary)}
      </p>
      <dl className="mt-3 grid gap-x-8 gap-y-3 text-sm sm:grid-cols-2">
        <div>
          <dt className="eyebrow mb-1">Supporting evidence</dt>
          <dd>
            <CitationList
              ids={hypothesis.supporting_evidence}
              onOpen={onOpen}
              label="Supporting evidence"
            />
          </dd>
        </div>
        <div>
          <dt className="eyebrow mb-1">Contradicting evidence</dt>
          <dd>
            {hypothesis.contradicting_evidence.length > 0 ? (
              <CitationList
                ids={hypothesis.contradicting_evidence}
                onOpen={onOpen}
                label="Contradicting evidence"
              />
            ) : (
              <span className="text-xs text-ink-3">None reported</span>
            )}
          </dd>
        </div>
        {missing.length > 0 && (
          <div>
            <dt className="eyebrow mb-1">Missing evidence</dt>
            <dd className="text-ink-2">
              <ul className="list-disc space-y-1 pl-4 text-xs">
                {missing.map((item) => (
                  <li key={item}>{stripCitations(item)}</li>
                ))}
              </ul>
            </dd>
          </div>
        )}
        {uncertainties.length > 0 && (
          <div>
            <dt className="eyebrow mb-1">Uncertainties</dt>
            <dd className="text-ink-2">
              <ul className="list-disc space-y-1 pl-4 text-xs">
                {uncertainties.map((item) => (
                  <li key={item}>{stripCitations(item)}</li>
                ))}
              </ul>
            </dd>
          </div>
        )}
        <div>
          <dt className="eyebrow mb-1">How to verify</dt>
          <dd className="text-ink-2">
            {hypothesis.verification_steps.length > 0 ? (
              <ol className="list-decimal space-y-1 pl-4">
                {hypothesis.verification_steps.map((step) => (
                  <li key={step}>{stripCitations(step)}</li>
                ))}
              </ol>
            ) : (
              "No steps suggested"
            )}
          </dd>
        </div>
        <div>
          <dt className="eyebrow mb-1">Limitations</dt>
          <dd className="text-ink-2">{stripCitations(hypothesis.limitations) || "None stated"}</dd>
        </div>
      </dl>
      {checks.length > 0 && (
        <div className="mt-3 border-t border-line pt-3">
          <p className="eyebrow mb-1.5">Support checks</p>
          <ul className="space-y-1 text-xs">
            {checks.map((c) => {
              const Icon =
                c.result === "supported"
                  ? CheckCircle2
                  : c.result === "contradicted"
                    ? XCircle
                    : HelpCircle;
              const tone =
                c.result === "supported"
                  ? "text-ok"
                  : c.result === "contradicted"
                    ? "text-critical"
                    : "text-ink-3";
              return (
                <li key={c.check} className="flex flex-wrap items-center gap-2 text-ink-2">
                  <Icon className={cx("h-3.5 w-3.5 shrink-0", tone)} aria-hidden="true" />
                  <span className="font-medium text-ink">{c.check}</span>
                  <span className={tone}>{humanize(c.result)}</span>
                  {c.evidence_ids && c.evidence_ids.length > 0 && (
                    <CitationList ids={c.evidence_ids} onOpen={onOpen} label="Check evidence" />
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </li>
  );
}

function ActionCard({
  item,
  onOpen,
}: {
  item: InvestigationRecommendedAction;
  onOpen: (id: string) => void;
}) {
  const details = [
    item.rationale ? ["Rationale", item.rationale] : null,
    item.risk ? ["Risk", item.risk] : null,
    item.prerequisites ? ["Prerequisites", item.prerequisites] : null,
    item.rollback ? ["Rollback", item.rollback] : null,
    item.expected_effect ? ["Expected effect", item.expected_effect] : null,
  ].filter((x): x is [string, string] => x !== null);

  return (
    <li className="rounded border border-line bg-sunken/40 p-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-ink">{stripCitations(item.action)}</span>
        {item.kind && (
          <span className="rounded-sm border border-line px-1.5 font-mono text-2xs text-ink-3">
            {humanize(item.kind)}
          </span>
        )}
      </div>
      {details.length > 0 && (
        <dl className="mt-2 grid gap-x-6 gap-y-1.5 text-xs sm:grid-cols-2">
          {details.map(([label, text]) => (
            <div key={label}>
              <dt className="eyebrow">{label}</dt>
              <dd className="text-ink-2">{stripCitations(text)}</dd>
            </div>
          ))}
        </dl>
      )}
      {item.evidence_ids && item.evidence_ids.length > 0 && (
        <div className="mt-2">
          <CitationList ids={item.evidence_ids} onOpen={onOpen} label="Action evidence" />
        </div>
      )}
    </li>
  );
}

/** Keeps recorded observations, unconfirmed hypotheses and suggested actions visibly separate. */
export function Findings({
  result,
  onOpen,
}: {
  result: InvestigationResponsePayload;
  onOpen: (id: string) => void;
}) {
  const abstained = result.status === "insufficient_evidence";
  return (
    <div className="space-y-4">
      {abstained && (
        <Notice tone="warning" title="The model abstained">
          The evidence collected was not enough to name a cause. Nothing below should be read as a
          root cause. Gather more telemetry for the affected services, then run the investigation
          again.
        </Notice>
      )}
      {result.status === "partial" && (
        <Notice tone="warning" title="Partial result">
          Part of this run did not complete, so the findings may be missing evidence.
        </Notice>
      )}

      {result.causal_graph && <CausalPath graph={result.causal_graph} />}

      <Panel
        title="Observed facts"
        description="Statements drawn from recorded telemetry, with their sources"
      >
        {result.observations.length === 0 ? (
          <p className="text-sm text-ink-3">The run recorded no observations.</p>
        ) : (
          <ul className="space-y-3">
            {result.observations.map((observation) => (
              <li key={observation.statement} className="text-sm">
                <p className="mb-1 max-w-prose text-ink">{stripCitations(observation.statement)}</p>
                <CitationList ids={observation.evidence_ids} onOpen={onOpen} />
              </li>
            ))}
          </ul>
        )}
      </Panel>

      <Panel
        title="Hypotheses"
        description="Competing causes inferred by the model — unconfirmed until a person reviews them"
      >
        {result.hypotheses.length === 0 ? (
          <p className="text-sm text-ink-3">No hypothesis was proposed.</p>
        ) : (
          <ol className="space-y-3">
            {result.hypotheses.map((hypothesis) => (
              <Hypothesis
                key={`${hypothesis.rank}-${hypothesis.summary}`}
                hypothesis={hypothesis}
                onOpen={onOpen}
              />
            ))}
          </ol>
        )}
      </Panel>

      <div className="grid items-start gap-4 lg:grid-cols-2">
        <Panel title="Suggested actions" description="Nothing here runs automatically">
          {result.recommended_actions.length === 0 ? (
            <p className="text-sm text-ink-3">No actions suggested.</p>
          ) : (
            <ul className="space-y-2.5">
              {result.recommended_actions.map((item) => (
                <ActionCard key={item.action} item={item} onOpen={onOpen} />
              ))}
            </ul>
          )}
        </Panel>
        <div className="space-y-4">
          <Panel title="Limits of this run">
            {result.limitations.length === 0 ? (
              <p className="text-sm text-ink-3">
                The model stated no limitations for the run as a whole.
              </p>
            ) : (
              <ul className="list-disc space-y-1.5 pl-4 text-sm text-ink-2 marker:text-ink-3">
                {result.limitations.map((item) => (
                  <li key={item}>{stripCitations(item)}</li>
                ))}
              </ul>
            )}
          </Panel>
          {result.execution && (
            <Panel title="Execution summary">
              <Facts
                className="grid-cols-2"
                items={[
                  { label: "Strategy", value: humanize(result.execution.strategy) },
                  { label: "Stop reason", value: humanize(result.execution.stop_reason) },
                  { label: "Tool calls", value: formatNumber(result.execution.tool_calls) },
                  { label: "Generations", value: formatNumber(result.execution.generations) },
                  ...(result.execution.retrieval_rounds !== undefined
                    ? [{ label: "Retrieval rounds", value: formatNumber(result.execution.retrieval_rounds) }]
                    : []),
                  ...(result.execution.estimated_cost_usd !== undefined
                    ? [{ label: "Estimated cost", value: formatUsd(result.execution.estimated_cost_usd) }]
                    : []),
                ]}
              />
            </Panel>
          )}
        </div>
      </div>
    </div>
  );
}
