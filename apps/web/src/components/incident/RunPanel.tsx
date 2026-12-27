"use client";

import React, { useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { apiClient } from "@/lib/api-client";
import { formatBetween, formatDuration, formatNumber, formatUsd, humanize } from "@/lib/format";
import { useResource } from "@/lib/use-resource";
import type { InvestigationRun, InvestigationStep } from "@/types/api";
import { CitationList } from "@/components/incident/citations";
import { StatusBadge } from "@/components/StatusBadge";
import { Button } from "@/components/ui/Button";
import { SelectField } from "@/components/ui/Field";
import { Facts, Notice, Panel } from "@/components/ui/Panel";
import { Time } from "@/components/ui/Time";
import { cx } from "@/components/ui/cx";

export const isActiveRun = (run?: InvestigationRun | null) =>
  run?.status === "QUEUED" || run?.status === "RUNNING";

function Progress({ run }: { run: InvestigationRun }) {
  const finished = !isActiveRun(run);
  const steps = [
    { label: "Queued", at: run.created_at, done: Boolean(run.started_at) || finished },
    { label: "Running", at: run.started_at, done: finished && Boolean(run.started_at) },
    {
      label: finished && run.status !== "COMPLETED" ? humanize(run.status) : "Finished",
      at: run.finished_at,
      done: finished,
    },
  ];
  const current = steps.findIndex((step) => !step.done);
  return (
    <ol className="grid grid-cols-3 gap-2">
      {steps.map((step, index) => (
        <li key={step.label} aria-current={index === current ? "step" : undefined}>
          <span
            className={cx(
              "block h-1 rounded-sm",
              step.done ? "bg-accent" : index === current ? "animate-pulse bg-accent/60" : "bg-line"
            )}
          />
          <span
            className={cx(
              "mt-1.5 block text-xs font-medium",
              step.done || index === current ? "text-ink" : "text-ink-3"
            )}
          >
            {step.label}
          </span>
          <span className="block text-2xs text-ink-3">
            <Time value={step.at} format="clock" />
          </span>
        </li>
      ))}
    </ol>
  );
}

function StepRow({
  step,
  onOpenEvidence,
}: {
  step: InvestigationStep;
  onOpenEvidence?: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const hasInput = step.input && Object.keys(step.input).length > 0;
  const totalTokens = (step.input_tokens ?? 0) + (step.output_tokens ?? 0);

  return (
    <li className="border-b border-line py-2 last:border-b-0">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
            <span className="num font-mono text-ink-3">#{step.seq}</span>
            <span className="rounded-sm border border-line px-1 font-mono text-2xs text-ink-3">
              {step.kind}
            </span>
            <span className="font-mono font-medium text-ink">{step.name}</span>
            <StatusBadge status={step.status} />
            <span className="text-ink-3">{humanize(step.stage)}</span>
          </div>
          {step.summary && <p className="mt-1 max-w-prose text-xs text-ink-2">{step.summary}</p>}
          {step.evidence_ids.length > 0 && onOpenEvidence && (
            <div className="mt-1">
              <CitationList ids={step.evidence_ids} onOpen={onOpenEvidence} label="Step evidence" />
            </div>
          )}
          {hasInput && (
            <button
              type="button"
              aria-expanded={open}
              onClick={() => setOpen((prev) => !prev)}
              className="mt-1 inline-flex items-center gap-1 rounded text-2xs font-medium text-accent hover:underline"
            >
              {open ? (
                <ChevronDown className="h-3 w-3" aria-hidden="true" />
              ) : (
                <ChevronRight className="h-3 w-3" aria-hidden="true" />
              )}
              {open ? "Hide arguments" : "Show arguments"}
            </button>
          )}
          {open && hasInput && (
            <pre className="thin-scroll mt-1 overflow-x-auto rounded border border-line bg-sunken p-2 font-mono text-2xs text-ink">
              {JSON.stringify(step.input, null, 2)}
            </pre>
          )}
        </div>
        <div className="num shrink-0 text-right text-2xs text-ink-3">
          {step.duration_ms !== null && <span className="block">{formatDuration(step.duration_ms)}</span>}
          {totalTokens > 0 && (
            <span className="block">
              {formatNumber(step.input_tokens)}/{formatNumber(step.output_tokens)} tok
            </span>
          )}
          {step.cost_usd !== null && <span className="block">{formatUsd(step.cost_usd)}</span>}
        </div>
      </div>
    </li>
  );
}

export interface RunPanelProps {
  runs: InvestigationRun[];
  run: InvestigationRun;
  onSelect: (runId: string) => void;
  onCancel: (runId: string) => void;
  onRetry: () => void;
  onOpenEvidence?: (id: string) => void;
  canRetry: boolean;
  busy: boolean;
}

export function RunPanel({
  runs,
  run,
  onSelect,
  onCancel,
  onRetry,
  onOpenEvidence,
  canRetry,
  busy,
}: RunPanelProps) {
  const usage = run.token_usage;
  const model = run.model_id ?? run.result?.model.id;
  const mode = run.provider_mode ?? run.result?.model.provider_mode;
  const active = isActiveRun(run);
  const stage = run.current_stage && run.current_stage !== "queued" ? humanize(run.current_stage) : null;
  const issues = run.findings?.validation_issues?.length ?? 0;

  const steps = useResource<InvestigationStep[]>(
    `steps:${run.id}:${run.status}`,
    () => apiClient.getInvestigationSteps(run.id),
    { pollMs: active ? 2000 : null }
  );
  const stepItems = steps.data ?? [];
  const stepCost = stepItems.reduce((sum, s) => sum + (s.cost_usd ?? 0), 0);
  const stepInTok = stepItems.reduce((sum, s) => sum + (s.input_tokens ?? 0), 0);
  const stepOutTok = stepItems.reduce((sum, s) => sum + (s.output_tokens ?? 0), 0);
  const strategy = run.result?.execution?.strategy ?? run.strategy ?? null;
  const lookups = stepItems.filter((s) => s.name === "find_similar_incidents").length;
  const memory = !strategy
    ? "Not recorded"
    : strategy !== "agent_memory"
      ? "Not enabled"
      : !steps.data
        ? "Enabled"
        : lookups === 0
          ? "Enabled, not looked up"
          : `Enabled, looked up ${lookups === 1 ? "once" : `${lookups} times`}`;
  const hasUsage = Boolean(usage?.total_tokens || stepInTok || stepOutTok);
  const cost =
    usage?.estimated_cost_usd ??
    run.result?.execution?.estimated_cost_usd ??
    (stepItems.some((s) => s.cost_usd !== null) ? stepCost : null);

  return (
    <Panel
      title={
        <span className="flex flex-wrap items-center gap-3">
          Investigation
          <StatusBadge status={run.status} />
        </span>
      }
      actions={
        <>
          {runs.length > 1 && (
            <SelectField
              label="Investigation run"
              hideLabel
              className="w-52"
              value={run.id}
              onChange={onSelect}
              options={runs.map((item, i) => ({
                value: item.id,
                label: `Attempt ${item.attempt ?? runs.length - i}: ${humanize(item.status)}${i === 0 ? " (latest)" : ""}`,
              }))}
            />
          )}
          {active && (
            <Button variant="danger" disabled={busy} onClick={() => onCancel(run.id)}>
              Cancel Investigation
            </Button>
          )}
        </>
      }
    >
      <div className="space-y-4">
        <div aria-live="polite">
          {active && (
            <div role="status" className="text-sm text-ink-2">
              <p className="font-medium text-ink">Investigation {run.status} — polling every 2s</p>
              <p>
                {stage
                  ? `Current stage: ${stage}.`
                  : "Waiting for the next stage to report progress."}
              </p>
            </div>
          )}
        </div>
        <Progress run={run} />
        {run.status === "FAILED" && (
          <Notice
            tone="critical"
            title="This run failed before producing findings"
            actions={
              canRetry ? (
                <Button size="sm" onClick={onRetry} disabled={busy}>
                  Retry
                </Button>
              ) : undefined
            }
          >
            <span className="break-words">{run.error_message ?? "No reason was recorded."}</span>
          </Notice>
        )}
        {issues > 0 && (
          <Notice tone="warning" title={`${issues} validation ${issues === 1 ? "issue" : "issues"}`}>
            Some model output did not pass citation or schema checks. Verify statements against
            their evidence.
          </Notice>
        )}
        <Facts
          className="grid-cols-2 sm:grid-cols-4"
          items={[
            {
              label: "Model",
              value:
                mode === "fixture"
                  ? `${model ?? "fixture"} (no model call)`
                  : (model ?? "Not recorded"),
            },
            {
              label: "Run time",
              value: run.latency_ms
                ? formatDuration(run.latency_ms)
                : formatBetween(run.started_at, run.finished_at),
            },
            {
              label: "Tokens in / out",
              value: hasUsage
                ? `${formatNumber(usage?.input_tokens ?? stepInTok)} / ${formatNumber(usage?.output_tokens ?? stepOutTok)}`
                : "Not reported",
            },
            {
              label: "Estimated cost",
              value: cost === null || cost === undefined ? "Not reported" : formatUsd(cost),
            },
            { label: "Strategy", value: strategy ? humanize(strategy) : "Not recorded" },
            { label: "Incident memory", value: memory },
            { label: "Prompt version", value: run.prompt_version ?? run.result?.model.prompt_version ?? "—" },
            {
              label: "Evidence collected",
              value: run.result?.evidence_registry
                ? formatNumber(run.result.evidence_registry.length)
                : "—",
            },
            { label: "Evidence from", value: <Time value={run.input_window?.start} /> },
            { label: "Evidence to", value: <Time value={run.input_window?.end} /> },
          ]}
        />
        {steps.error && (
          <Notice tone="warning" title="Step history could not be loaded">
            The result below is complete. Reload the page to try the history again.
          </Notice>
        )}
        {stepItems.length > 0 && (
          <details className="rounded border border-line bg-sunken/40 px-3 py-2" open={active}>
            <summary className="text-xs font-semibold text-ink">
              Step and tool history ({stepItems.length})
            </summary>
            <ol className="mt-2" aria-label="Investigation step history">
              {stepItems.map((step) => (
                <StepRow key={`${step.seq}-${step.name}`} step={step} onOpenEvidence={onOpenEvidence} />
              ))}
            </ol>
          </details>
        )}
      </div>
    </Panel>
  );
}
