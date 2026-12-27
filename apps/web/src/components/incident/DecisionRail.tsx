"use client";

import React, { useState } from "react";
import { TRANSITIONS } from "@/lib/access";
import { apiClient } from "@/lib/api-client";
import { formatNumber, humanize, shortId } from "@/lib/format";
import { type ResourceError, toResourceError } from "@/lib/use-resource";
import type { Incident, IncidentState, ReviewDecisionRecord, ReviewDecisionType } from "@/types/api";
import { ErrorState } from "@/components/ErrorState";
import { StatusBadge } from "@/components/StatusBadge";
import { Button } from "@/components/ui/Button";
import { Field, SelectField, controlClass } from "@/components/ui/Field";
import { Dialog } from "@/components/ui/Overlay";
import { Facts, Panel } from "@/components/ui/Panel";
import { Time } from "@/components/ui/Time";
import { notify } from "@/components/ui/Toast";
import { cx } from "@/components/ui/cx";

const DECISIONS: Array<{ value: ReviewDecisionType; label: string; past: string }> = [
  { value: "accept", label: "Accept", past: "Accepted" },
  { value: "modify", label: "Modify", past: "Modified" },
  { value: "reject", label: "Reject", past: "Rejected" },
];

const textareaClass = cx(controlClass, "h-auto min-h-16 py-1.5");

function ReviewForm({ incident, onSaved }: { incident: Incident; onSaved: () => void }) {
  const [decision, setDecision] = useState<ReviewDecisionType>("accept");
  const [reason, setReason] = useState("");
  const [summary, setSummary] = useState("");
  const [invalid, setInvalid] = useState<{ reason?: string; summary?: string }>({});
  const [error, setError] = useState<ResourceError | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const problems = {
      reason: reason.trim().length < 3 ? "Explain the decision in at least 3 characters." : undefined,
      summary: decision === "modify" && !summary.trim() ? "Write the corrected conclusion." : undefined,
    };
    setInvalid(problems);
    if (problems.reason || problems.summary) return;
    setBusy(true);
    setError(null);
    try {
      await apiClient.createIncidentReview(incident.id, {
        decision,
        reason: reason.trim(),
        revised_summary: decision === "modify" ? summary.trim() : undefined,
        expected_version: incident.version,
      });
      setReason("");
      setSummary("");
      notify("Review recorded.");
      onSaved();
    } catch (err) {
      setError(toResourceError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={(e) => void submit(e)} noValidate className="space-y-3">
      <fieldset>
        <legend className="mb-1 text-xs font-medium text-ink-2">Decision</legend>
        <div className="grid grid-cols-3 rounded border border-line-strong p-0.5">
          {DECISIONS.map((option) => (
            <label
              key={option.value}
              className={cx(
                "cursor-pointer rounded-sm py-1 text-center text-sm font-medium has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-accent",
                decision === option.value ? "bg-accent-soft text-accent" : "text-ink-2 hover:text-ink"
              )}
            >
              <input type="radio" name="decision" value={option.value} checked={decision === option.value} onChange={() => setDecision(option.value)} className="sr-only" />
              {option.label}
            </label>
          ))}
        </div>
      </fieldset>
      {decision === "modify" && (
        <Field label="Corrected conclusion" error={invalid.summary}>
          {(props) => <textarea {...props} value={summary} onChange={(e) => setSummary(e.target.value)} className={textareaClass} />}
        </Field>
      )}
      <Field label="Reason" error={invalid.reason}>
        {(props) => <textarea {...props} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="What did you check?" className={textareaClass} />}
      </Field>
      {error && <ErrorState title="Review not recorded" {...error} />}
      <Button type="submit" variant="primary" disabled={busy} className="w-full">
        {busy ? "Submitting…" : "Submit Review"}
      </Button>
      <p className="text-xs text-ink-3">The original model output is kept unchanged alongside your decision.</p>
    </form>
  );
}

function StateDialog({ incident, onClose, onChanged }: { incident: Incident; onClose: () => void; onChanged: () => void }) {
  const options = TRANSITIONS[incident.state];
  const [target, setTarget] = useState<IncidentState>(options[0]!);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<ResourceError | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await apiClient.transitionIncidentState(incident.id, {
        state: target,
        expected_version: incident.version,
        reason: reason.trim() || undefined,
      });
      notify(`Incident moved to ${humanize(target).toLowerCase()}.`);
      onChanged();
      onClose();
    } catch (err) {
      setError(toResourceError(err));
      setBusy(false);
    }
  };

  return (
    <Dialog title="Change incident state" description={`Currently ${humanize(incident.state).toLowerCase()}. Only valid next states are listed.`} onClose={onClose}>
      <form onSubmit={(e) => void submit(e)} className="space-y-4">
        <SelectField label="New state" value={target} onChange={(value) => setTarget(value as IncidentState)} options={options.map((value) => ({ value, label: humanize(value) }))} />
        <Field label="Note" hint="Recorded in the audit log.">
          {(props) => <textarea {...props} value={reason} onChange={(e) => setReason(e.target.value)} className={textareaClass} />}
        </Field>
        {error && <ErrorState title="State not changed" {...error} />}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={busy}>
            Change state
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

export interface DecisionRailProps {
  incident: Incident;
  reviews: ReviewDecisionRecord[];
  canLead: boolean;
  /** Whether an investigation produced findings to decide on. */
  canReview: boolean;
  onChanged: () => void;
}

/** Everything a person decides about the incident, kept apart from model output. */
export function DecisionRail({ incident, reviews, canLead, canReview, onChanged }: DecisionRailProps) {
  const [changing, setChanging] = useState(false);
  return (
    <div className="space-y-4">
      <Panel
        title="Incident"
        actions={
          canLead ? (
            <Button size="sm" onClick={() => setChanging(true)}>
              Change state
            </Button>
          ) : undefined
        }
      >
        <Facts
          className="grid-cols-2"
          items={[
            { label: "State", value: <StatusBadge status={incident.state} /> },
            { label: "Occurrences", value: formatNumber(incident.occurrence_count) },
            { label: "Opened", value: <Time value={incident.opened_at} /> },
            { label: "Last seen", value: <Time value={incident.last_seen_at} /> },
            { label: "Resolved", value: incident.resolved_at ? <Time value={incident.resolved_at} /> : "Not yet" },
            { label: "Origin", value: humanize(incident.origin) },
            { label: "Affected services", value: incident.affected_services.join(", ") || "None listed" },
            { label: "Fingerprint", value: <span title={incident.fingerprint}>{shortId(incident.fingerprint, 14)}</span>, mono: true },
          ]}
        />
      </Panel>

      <Panel title="Human review" description="Your decision on the latest investigation">
        {canLead && !canReview ? (
          <p className="text-sm text-ink-2">There is nothing to review until an investigation has finished.</p>
        ) : canLead ? (
          <ReviewForm incident={incident} onSaved={onChanged} />
        ) : (
          <p className="text-sm text-ink-2">
            Read-only view. An <strong className="font-medium text-ink">admin</strong> or <strong className="font-medium text-ink">incident lead</strong> role is required to submit review decisions.
          </p>
        )}
        {reviews.length > 0 && (
          <div className="mt-4 border-t border-line pt-3">
            <h3 className="mb-2 text-xs font-medium text-ink-3">Recorded decisions</h3>
            <ul className="space-y-3">
              {reviews.map((review, index) => (
                <li key={review.id ?? index} className="text-sm">
                  <p className="flex items-baseline justify-between gap-2">
                    <span className="font-medium text-ink">{DECISIONS.find((d) => d.value === review.decision)?.past ?? review.decision}</span>
                    <span className="text-xs text-ink-3">
                      <Time value={review.created_at} format="relative" />
                    </span>
                  </p>
                  {review.revised_summary && <p className="text-ink">{review.revised_summary}</p>}
                  <p className="break-words text-ink-2">{review.reason}</p>
                </li>
              ))}
            </ul>
          </div>
        )}
      </Panel>
      {changing && <StateDialog incident={incident} onClose={() => setChanging(false)} onChanged={onChanged} />}
    </div>
  );
}
