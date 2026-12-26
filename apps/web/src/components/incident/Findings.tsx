"use client";

import React from "react";
import type { InvestigationHypothesis, InvestigationResponsePayload } from "@/types/api";
import { CitationList, stripCitations } from "@/components/incident/citations";
import { ConfidenceBadge } from "@/components/StatusBadge";
import { Notice, Panel } from "@/components/ui/Panel";

function Hypothesis({ hypothesis, onOpen }: { hypothesis: InvestigationHypothesis; onOpen: (id: string) => void }) {
  return (
    <li className="inferred p-4">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <span className="num text-xs font-semibold text-ink-3">Hypothesis {hypothesis.rank}</span>
        <ConfidenceBadge level={hypothesis.confidence} />
        <span className="ml-auto flex flex-wrap gap-x-3 text-xs text-ink-3">
          <span className="font-mono">{hypothesis.cause_category}</span>
          <span>{hypothesis.affected_service}</span>
        </span>
      </div>
      <p className="mt-2 max-w-prose text-md font-medium leading-6 text-ink">{stripCitations(hypothesis.summary)}</p>
      <dl className="mt-3 grid gap-x-8 gap-y-3 text-sm sm:grid-cols-2">
        <div>
          <dt className="eyebrow mb-1">Supporting evidence</dt>
          <dd>
            <CitationList ids={hypothesis.supporting_evidence} onOpen={onOpen} label="Supporting evidence" />
          </dd>
        </div>
        <div>
          <dt className="eyebrow mb-1">Contradicting evidence</dt>
          <dd>
            {hypothesis.contradicting_evidence.length > 0 ? (
              <CitationList ids={hypothesis.contradicting_evidence} onOpen={onOpen} label="Contradicting evidence" />
            ) : (
              <span className="text-xs text-ink-3">None reported by the model</span>
            )}
          </dd>
        </div>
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
    </li>
  );
}

/** Keeps recorded observations, unconfirmed hypotheses and suggested actions visibly separate. */
export function Findings({ result, onOpen }: { result: InvestigationResponsePayload; onOpen: (id: string) => void }) {
  const abstained = result.status === "insufficient_evidence";
  return (
    <div className="space-y-4">
      {abstained && (
        <Notice tone="warning" title="The model abstained">
          The evidence collected was not enough to name a cause. Nothing below should be read as a root cause. Gather more telemetry for the affected services, then run the investigation again.
        </Notice>
      )}
      {result.status === "partial" && (
        <Notice tone="warning" title="Partial result">
          Part of this run did not complete, so the findings may be missing evidence.
        </Notice>
      )}

      <Panel title="Observed facts" description="Statements drawn from recorded telemetry, with their sources">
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

      <Panel title="Hypotheses" description="Inferred by the model and unconfirmed until a person reviews them">
        {result.hypotheses.length === 0 ? (
          <p className="text-sm text-ink-3">No hypothesis was proposed.</p>
        ) : (
          <ol className="space-y-3">
            {result.hypotheses.map((hypothesis) => (
              <Hypothesis key={`${hypothesis.rank}-${hypothesis.summary}`} hypothesis={hypothesis} onOpen={onOpen} />
            ))}
          </ol>
        )}
      </Panel>

      <div className="grid items-start gap-4 lg:grid-cols-2">
        <Panel title="Suggested actions" description="Nothing here runs automatically">
          {result.recommended_actions.length === 0 ? (
            <p className="text-sm text-ink-3">No actions suggested.</p>
          ) : (
            <ul className="list-disc space-y-1.5 pl-4 text-sm text-ink-2 marker:text-ink-3">
              {result.recommended_actions.map((item) => (
                <li key={item.action}>{stripCitations(item.action)}</li>
              ))}
            </ul>
          )}
        </Panel>
        <Panel title="Limits of this run">
          {result.limitations.length === 0 ? (
            <p className="text-sm text-ink-3">The model stated no limitations for the run as a whole.</p>
          ) : (
            <ul className="list-disc space-y-1.5 pl-4 text-sm text-ink-2 marker:text-ink-3">
              {result.limitations.map((item) => (
                <li key={item}>{stripCitations(item)}</li>
              ))}
            </ul>
          )}
        </Panel>
      </div>
    </div>
  );
}
