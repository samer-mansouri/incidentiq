"use client";

import React, { useEffect, useState } from "react";
import { Download, FileJson, FileText, Save, Sparkles } from "lucide-react";
import { apiClient } from "@/lib/api-client";
import { formatDuration, humanize } from "@/lib/format";
import { type ResourceError, toResourceError, useResource } from "@/lib/use-resource";
import type { PostmortemBody, PostmortemRecord } from "@/types/api";
import { EmptyState } from "@/components/EmptyState";
import { ErrorState } from "@/components/ErrorState";
import { Button, buttonClass } from "@/components/ui/Button";
import { Field, SelectField, controlClass } from "@/components/ui/Field";
import { Menu, menuItemClass } from "@/components/ui/Menu";
import { Facts, Notice, Panel } from "@/components/ui/Panel";
import { SkeletonRows } from "@/components/ui/Skeleton";
import { Time } from "@/components/ui/Time";
import { notify } from "@/components/ui/Toast";
import { cx } from "@/components/ui/cx";

const textareaClass = cx(controlClass, "h-auto min-h-16 py-1.5");

const linesToList = (raw: string): string[] =>
  raw
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);

export function PostmortemPanel({
  incidentId,
  canLead,
}: {
  incidentId: string;
  canLead: boolean;
}) {
  const versions = useResource<PostmortemRecord[]>(
    `postmortems:${incidentId}`,
    () => apiClient.listPostmortems(incidentId)
  );
  const [selectedVersion, setSelectedVersion] = useState<number | null>(null);
  const current =
    versions.data?.find((v) => v.version === selectedVersion) ?? versions.data?.[0] ?? null;

  const [editing, setEditing] = useState(false);
  const [summary, setSummary] = useState("");
  const [detection, setDetection] = useState("");
  const [rootCauseText, setRootCauseText] = useState("");
  const [contributing, setContributing] = useState("");
  const [mitigation, setMitigation] = useState("");
  const [recovery, setRecovery] = useState("");
  const [lessons, setLessons] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ResourceError | null>(null);

  useEffect(() => {
    if (!current) return;
    setSummary(current.body.summary ?? "");
    setDetection(current.body.detection ?? "");
    setRootCauseText(current.body.root_cause.text ?? "");
    setContributing(current.body.contributing_factors.join("\n"));
    setMitigation(current.body.mitigation ?? "");
    setRecovery(current.body.recovery ?? "");
    setLessons(current.body.lessons.join("\n"));
  }, [current]);

  const generate = async () => {
    setBusy(true);
    setError(null);
    try {
      const draft = await apiClient.generatePostmortem(incidentId);
      setSelectedVersion(draft.version);
      setEditing(false);
      notify(`Draft v${draft.version} generated.`);
      await versions.reload();
    } catch (err) {
      setError(toResourceError(err));
    } finally {
      setBusy(false);
    }
  };

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!current) return;
    setBusy(true);
    setError(null);
    try {
      const nextBody: PostmortemBody = {
        ...current.body,
        summary: summary.trim() || null,
        detection: detection.trim() || null,
        root_cause: {
          ...current.body.root_cause,
          text: rootCauseText.trim() || null,
        },
        contributing_factors: linesToList(contributing),
        mitigation: mitigation.trim() || null,
        recovery: recovery.trim() || null,
        lessons: linesToList(lessons),
      };
      const saved = await apiClient.savePostmortem(incidentId, nextBody);
      setSelectedVersion(saved.version);
      setEditing(false);
      notify(`Saved postmortem v${saved.version}.`);
      await versions.reload();
    } catch (err) {
      setError(toResourceError(err));
    } finally {
      setBusy(false);
    }
  };

  const exportFile = async (format: "markdown" | "json") => {
    if (!current) return;
    try {
      const content = await apiClient.exportPostmortem(incidentId, current.version, format);
      const url = URL.createObjectURL(
        new Blob([content], {
          type: format === "json" ? "application/json" : "text/markdown;charset=utf-8",
        })
      );
      const link = document.createElement("a");
      link.href = url;
      link.download = `postmortem-${incidentId}-v${current.version}.${format === "json" ? "json" : "md"}`;
      link.click();
      URL.revokeObjectURL(url);
      notify("Postmortem exported.");
    } catch (err) {
      notify(toResourceError(err).message, "critical");
    }
  };

  return (
    <Panel
      title="Postmortem"
      description="Versioned incident write-up generated from recorded data and human edits"
      actions={
        <div className="flex flex-wrap items-center gap-2">
          {(versions.data?.length ?? 0) > 1 && (
            <SelectField
              label="Version"
              hideLabel
              className="w-36"
              value={String(current?.version ?? "")}
              onChange={(v) => setSelectedVersion(Number(v))}
              options={(versions.data ?? []).map((v) => ({
                value: String(v.version),
                label: `v${v.version} (${v.origin})`,
              }))}
            />
          )}
          {current && (
            <Menu
              label="Export postmortem"
              triggerClassName={buttonClass()}
              trigger={
                <>
                  <Download className="h-3.5 w-3.5" aria-hidden="true" />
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
                        void exportFile(format);
                      }}
                    >
                      <Icon className="h-4 w-4" aria-hidden="true" />
                      {format === "markdown" ? "Markdown" : "JSON"}
                    </button>
                  );
                })
              }
            </Menu>
          )}
          {canLead && current && !editing && (
            <Button size="sm" onClick={() => setEditing(true)}>
              Edit
            </Button>
          )}
          {canLead && (
            <Button size="sm" variant={current ? "secondary" : "primary"} disabled={busy} onClick={() => void generate()}>
              <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
              {current ? "Regenerate draft" : "Generate draft"}
            </Button>
          )}
        </div>
      }
    >
      <div className="space-y-4">
        {error && <ErrorState title="Postmortem action failed" {...error} />}
        {versions.error ? (
          <ErrorState
            title="Postmortems unavailable"
            {...versions.error}
            onRetry={() => void versions.reload()}
          />
        ) : versions.loading ? (
          <SkeletonRows rows={4} label="Loading postmortem" />
        ) : !current ? (
          <EmptyState
            title="No postmortem draft yet"
            description={
              canLead
                ? "Generate a draft from this incident's timeline, alerts, deployments, and review."
                : "An admin or incident lead can generate a postmortem draft."
            }
          />
        ) : editing ? (
          <form onSubmit={(e) => void save(e)} className="space-y-3">
            <Field label="Summary">
              {(props) => (
                <textarea {...props} value={summary} onChange={(e) => setSummary(e.target.value)} className={textareaClass} />
              )}
            </Field>
            <Field label="Detection">
              {(props) => (
                <textarea {...props} value={detection} onChange={(e) => setDetection(e.target.value)} className={textareaClass} />
              )}
            </Field>
            <Field label="Root cause">
              {(props) => (
                <textarea {...props} value={rootCauseText} onChange={(e) => setRootCauseText(e.target.value)} className={textareaClass} />
              )}
            </Field>
            <Field label="Contributing factors" hint="One item per line.">
              {(props) => (
                <textarea {...props} value={contributing} onChange={(e) => setContributing(e.target.value)} className={textareaClass} />
              )}
            </Field>
            <Field label="Mitigation">
              {(props) => (
                <textarea {...props} value={mitigation} onChange={(e) => setMitigation(e.target.value)} className={textareaClass} />
              )}
            </Field>
            <Field label="Recovery">
              {(props) => (
                <textarea {...props} value={recovery} onChange={(e) => setRecovery(e.target.value)} className={textareaClass} />
              )}
            </Field>
            <Field label="Lessons learned" hint="One item per line.">
              {(props) => (
                <textarea {...props} value={lessons} onChange={(e) => setLessons(e.target.value)} className={textareaClass} />
              )}
            </Field>
            <div className="flex justify-end gap-2">
              <Button onClick={() => setEditing(false)}>Cancel</Button>
              <Button type="submit" variant="primary" disabled={busy}>
                <Save className="h-3.5 w-3.5" aria-hidden="true" />
                {busy ? "Saving…" : "Save new version"}
              </Button>
            </div>
          </form>
        ) : (
          <div className="space-y-4 text-sm">
            {current.body.root_cause.basis !== "reviewed" && (
              <Notice tone="warning" title={`Root cause is ${humanize(current.body.root_cause.basis).toLowerCase()}`}>
                Verify this write-up before sharing externally.
              </Notice>
            )}
            <Facts
              className="grid-cols-2 sm:grid-cols-4"
              items={[
                { label: "Version", value: `v${current.version} (${current.origin})` },
                { label: "Created", value: <Time value={current.created_at} /> },
                {
                  label: "Duration",
                  value:
                    current.body.impact.duration_seconds !== null
                      ? formatDuration(current.body.impact.duration_seconds * 1000)
                      : "Not recorded",
                },
                {
                  label: "Failed / total req",
                  value:
                    current.body.impact.total_requests !== null
                      ? `${current.body.impact.failed_requests ?? 0} / ${current.body.impact.total_requests}`
                      : "Not recorded",
                },
              ]}
            />
            {(
              [
                ["Summary", current.body.summary],
                ["Detection", current.body.detection],
                ["Root cause", current.body.root_cause.text],
                ["Mitigation", current.body.mitigation],
                ["Recovery", current.body.recovery],
              ] as const
            ).map(([label, text]) => (
              <section key={label}>
                <h3 className="eyebrow mb-1">{label}</h3>
                <p className="max-w-prose whitespace-pre-wrap text-ink-2">
                  {text || "Not recorded"}
                </p>
              </section>
            ))}
            <section>
              <h3 className="eyebrow mb-1">Contributing factors</h3>
              {current.body.contributing_factors.length === 0 ? (
                <p className="text-ink-3">Not recorded</p>
              ) : (
                <ul className="list-disc space-y-1 pl-4 text-ink-2">
                  {current.body.contributing_factors.map((item, i) => (
                    <li key={i}>{item}</li>
                  ))}
                </ul>
              )}
            </section>
            <section>
              <h3 className="eyebrow mb-1">Lessons learned</h3>
              {current.body.lessons.length === 0 ? (
                <p className="text-ink-3">Not recorded</p>
              ) : (
                <ul className="list-disc space-y-1 pl-4 text-ink-2">
                  {current.body.lessons.map((item, i) => (
                    <li key={i}>{item}</li>
                  ))}
                </ul>
              )}
            </section>
            <section>
              <h3 className="eyebrow mb-1">Follow-ups</h3>
              {current.body.follow_ups.length === 0 ? (
                <p className="text-ink-3">Not recorded</p>
              ) : (
                <ul className="list-disc space-y-1 pl-4 text-ink-2">
                  {current.body.follow_ups.map((item, i) => (
                    <li key={i}>
                      {item.action}{" "}
                      <span className="text-xs text-ink-3">
                        (Owner: {item.owner ?? "unassigned"})
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        )}
      </div>
    </Panel>
  );
}
