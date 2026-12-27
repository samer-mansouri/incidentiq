"use client";

import React, { useState } from "react";
import { apiClient } from "@/lib/api-client";
import { type ResourceError, toResourceError } from "@/lib/use-resource";
import type { Incident } from "@/types/api";
import { ErrorState } from "@/components/ErrorState";
import { StatusBadge } from "@/components/StatusBadge";
import { Button } from "@/components/ui/Button";
import { Field, TextField, controlClass } from "@/components/ui/Field";
import { Panel } from "@/components/ui/Panel";
import { notify } from "@/components/ui/Toast";
import { cx } from "@/components/ui/cx";

export interface MemoryPanelProps {
  incident: Incident;
  hasReview: boolean;
  canLead: boolean;
  onRecorded?: () => void;
}

export function MemoryPanel({ incident, hasReview, canLead, onRecorded }: MemoryPanelProps) {
  const [resolution, setResolution] = useState("");
  const [causeCategory, setCauseCategory] = useState("");
  const [originService, setOriginService] = useState("");
  const [recordedTrust, setRecordedTrust] = useState<string | null>(null);
  const [error, setError] = useState<ResourceError | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const saved = await apiClient.recordIncidentMemory(incident.id, {
        resolution: resolution.trim() || undefined,
        cause_category: causeCategory.trim() || undefined,
        origin_service: originService.trim() || undefined,
      });
      setRecordedTrust(saved.trust);
      setResolution("");
      notify("Incident memory recorded.");
      onRecorded?.();
    } catch (err) {
      setError(toResourceError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel
      title="Incident memory"
      description="Save a reviewed diagnosis so future investigations can compare against it"
    >
      {!canLead ? (
        <p className="text-sm text-ink-2">
          An <strong className="font-medium text-ink">admin</strong> or{" "}
          <strong className="font-medium text-ink">incident lead</strong> role is required to record
          incident memory.
        </p>
      ) : !hasReview ? (
        <p className="text-sm text-ink-3">
          Submit a human review first before recording this incident to memory.
        </p>
      ) : (
        <form onSubmit={(e) => void submit(e)} className="space-y-3">
          {recordedTrust && (
            <div className="flex items-center gap-2 text-xs text-ink-2">
              <span>Last saved as</span>
              <StatusBadge status={recordedTrust} />
            </div>
          )}
          <Field label="Resolution note (optional)">
            {(props) => (
              <textarea
                {...props}
                value={resolution}
                onChange={(e) => setResolution(e.target.value)}
                placeholder="What fixed the incident?"
                className={cx(controlClass, "h-auto min-h-14 py-1.5")}
              />
            )}
          </Field>
          <TextField
            label="Corrected cause category (optional)"
            value={causeCategory}
            onChange={setCauseCategory}
            mono
            placeholder="e.g. db_lock_contention"
          />
          <TextField
            label="Corrected origin service (optional)"
            value={originService}
            onChange={setOriginService}
            mono
            placeholder={incident.affected_services[0] ?? "service-slug"}
          />
          {error && <ErrorState title="Memory not recorded" {...error} />}
          <Button type="submit" disabled={busy} className="w-full">
            {busy ? "Recording…" : "Record memory"}
          </Button>
        </form>
      )}
    </Panel>
  );
}
