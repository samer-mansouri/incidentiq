"use client";

import React from "react";
import { formatBetween, formatDuration, formatNumber, formatUsd, humanize } from "@/lib/format";
import type { InvestigationRun } from "@/types/api";
import { StatusBadge } from "@/components/StatusBadge";
import { Button } from "@/components/ui/Button";
import { SelectField } from "@/components/ui/Field";
import { Facts, Notice, Panel } from "@/components/ui/Panel";
import { Time } from "@/components/ui/Time";
import { cx } from "@/components/ui/cx";

export const isActiveRun = (run?: InvestigationRun | null) => run?.status === "QUEUED" || run?.status === "RUNNING";

function Progress({ run }: { run: InvestigationRun }) {
  const finished = !isActiveRun(run);
  const steps = [
    { label: "Queued", at: run.created_at, done: Boolean(run.started_at) || finished },
    { label: "Running", at: run.started_at, done: finished && Boolean(run.started_at) },
    { label: finished && run.status !== "COMPLETED" ? humanize(run.status) : "Finished", at: run.finished_at, done: finished },
  ];
  const current = steps.findIndex((step) => !step.done);
  return (
    <ol className="grid grid-cols-3 gap-2">
      {steps.map((step, index) => (
        <li key={step.label} aria-current={index === current ? "step" : undefined}>
          <span className={cx("block h-1 rounded-sm", step.done ? "bg-accent" : index === current ? "animate-pulse bg-accent/60" : "bg-line")} />
          <span className={cx("mt-1.5 block text-xs font-medium", step.done || index === current ? "text-ink" : "text-ink-3")}>{step.label}</span>
          <span className="block text-2xs text-ink-3">
            <Time value={step.at} format="clock" />
          </span>
        </li>
      ))}
    </ol>
  );
}

export interface RunPanelProps {
  runs: InvestigationRun[];
  run: InvestigationRun;
  onSelect: (runId: string) => void;
  onCancel: (runId: string) => void;
  onRetry: () => void;
  canRetry: boolean;
  busy: boolean;
}

export function RunPanel({ runs, run, onSelect, onCancel, onRetry, canRetry, busy }: RunPanelProps) {
  const usage = run.token_usage;
  const model = run.model_id ?? run.result?.model.id;
  const mode = run.provider_mode ?? run.result?.model.provider_mode;
  const active = isActiveRun(run);
  const stage = run.current_stage && run.current_stage !== "queued" ? humanize(run.current_stage) : null;
  const issues = run.findings?.validation_issues?.length ?? 0;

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
        {active && (
          <div role="status" className="text-sm text-ink-2">
            <p className="font-medium text-ink">Investigation {run.status} — polling every 2s</p>
            <p>{stage ? `Current stage: ${stage}.` : "Individual stages are not reported while a run is in progress."}</p>
          </div>
        )}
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
            Some model output did not pass citation or schema checks. Verify statements against their evidence.
          </Notice>
        )}
        <Facts
          className="grid-cols-2 sm:grid-cols-4"
          items={[
            { label: "Model", value: mode === "fixture" ? `${model ?? "fixture"} (no model call)` : (model ?? "Not recorded") },
            { label: "Run time", value: run.latency_ms ? formatDuration(run.latency_ms) : formatBetween(run.started_at, run.finished_at) },
            { label: "Tokens in / out", value: usage?.total_tokens ? `${formatNumber(usage.input_tokens)} / ${formatNumber(usage.output_tokens)}` : "Not reported" },
            { label: "Estimated cost", value: usage?.estimated_cost_usd === null || usage?.estimated_cost_usd === undefined ? "Not reported" : formatUsd(usage.estimated_cost_usd) },
            { label: "Prompt version", value: run.prompt_version ?? run.result?.model.prompt_version ?? "—" },
            { label: "Evidence collected", value: run.result?.evidence_registry ? formatNumber(run.result.evidence_registry.length) : "—" },
            { label: "Evidence from", value: <Time value={run.input_window?.start} /> },
            { label: "Evidence to", value: <Time value={run.input_window?.end} /> },
          ]}
        />
      </div>
    </Panel>
  );
}
