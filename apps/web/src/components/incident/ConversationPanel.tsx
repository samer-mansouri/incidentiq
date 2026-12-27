"use client";

import React, { useEffect, useState } from "react";
import { MessageSquarePlus, Send, Wrench } from "lucide-react";
import { apiClient } from "@/lib/api-client";
import { type ResourceError, toResourceError, useResource } from "@/lib/use-resource";
import type { ConversationEvidence, ConversationMessage, IncidentConversation } from "@/types/api";
import { EmptyState } from "@/components/EmptyState";
import { ErrorState } from "@/components/ErrorState";
import { CitationList } from "@/components/incident/citations";
import { StatusBadge } from "@/components/StatusBadge";
import { Button } from "@/components/ui/Button";
import { Field, SelectField, controlClass } from "@/components/ui/Field";
import { Panel } from "@/components/ui/Panel";
import { SkeletonRows } from "@/components/ui/Skeleton";
import { Time } from "@/components/ui/Time";
import { cx } from "@/components/ui/cx";

export interface ConversationPanelProps {
  incidentId: string;
  readOnly?: boolean;
  onOpenEvidence: (id: string, entries?: ConversationEvidence[]) => void;
}

export function ConversationPanel({ incidentId, readOnly = false, onOpenEvidence }: ConversationPanelProps) {
  const list = useResource<IncidentConversation[]>(
    `convs:${incidentId}`,
    () => apiClient.listIncidentConversations(incidentId)
  );
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const activeId = selectedId ?? list.data?.[0]?.id ?? null;

  const messages = useResource<ConversationMessage[]>(
    activeId ? `msgs:${incidentId}:${activeId}` : null,
    () => apiClient.listConversationMessages(incidentId, activeId!)
  );

  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState<string | null>(null);
  const [sendError, setSendError] = useState<ResourceError | null>(null);
  const [starting, setStarting] = useState(false);

  useEffect(() => {
    setSendError(null);
  }, [activeId]);

  const startConversation = async (): Promise<IncidentConversation | null> => {
    setStarting(true);
    setSendError(null);
    try {
      const created = await apiClient.createIncidentConversation(incidentId);
      list.setData([created, ...(list.data ?? [])]);
      setSelectedId(created.id);
      return created;
    } catch (err) {
      setSendError(toResourceError(err));
      return null;
    } finally {
      setStarting(false);
    }
  };

  const send = async (content: string) => {
    const text = content.trim();
    if (!text) return;
    setSendError(null);
    setPending(text);
    try {
      let targetId = activeId;
      if (!targetId) {
        const created = await startConversation();
        if (!created) return;
        targetId = created.id;
      }
      const res = await apiClient.sendConversationMessage(incidentId, targetId, text);
      const current = messages.data ?? [];
      messages.setData([...current, res.user, res.assistant]);
      setDraft("");
    } catch (err) {
      setSendError(toResourceError(err, "The message could not be answered."));
    } finally {
      setPending(null);
    }
  };

  const items = messages.data ?? [];

  return (
    <Panel
      title="Investigation conversation"
      description="Ask follow-up questions with live evidence lookup. Answers may take up to 60 seconds."
      actions={
        <div className="flex flex-wrap items-center gap-2">
          {(list.data?.length ?? 0) > 1 && (
            <SelectField
              label="Conversation"
              hideLabel
              className="w-48"
              value={activeId ?? ""}
              onChange={setSelectedId}
              options={(list.data ?? []).map((c, idx) => ({
                value: c.id,
                label: `Thread ${idx + 1} (${c.id.slice(0, 6)})`,
              }))}
            />
          )}
          {!readOnly && (
            <Button size="sm" onClick={() => void startConversation()} disabled={starting || pending !== null}>
              <MessageSquarePlus className="h-3.5 w-3.5" aria-hidden="true" />
              New thread
            </Button>
          )}
        </div>
      }
    >
      <div className="space-y-4">
        {list.error && (
          <ErrorState
            title="Conversations unavailable"
            {...list.error}
            onRetry={() => void list.reload()}
          />
        )}
        {messages.error && (
          <ErrorState
            title="Messages unavailable"
            {...messages.error}
            onRetry={() => void messages.reload()}
          />
        )}

        <div aria-live="polite" className="space-y-3">
          {messages.loading && activeId ? (
            <SkeletonRows rows={3} label="Loading conversation" />
          ) : items.length === 0 && !pending ? (
            <EmptyState
              title="No messages yet"
              description={readOnly ? "Nobody asked a question about this incident." : "Ask about timelines, error spikes, deployments, or trace evidence for this incident."}
            />
          ) : (
            <ol className="space-y-3">
              {items.map((msg) => (
                <li
                  key={msg.id}
                  className={cx(
                    "rounded-md border p-3 text-sm",
                    msg.role === "user"
                      ? "border-line bg-sunken"
                      : "border-line-strong bg-surface"
                  )}
                >
                  <div className="mb-1 flex items-center justify-between gap-2 text-xs text-ink-3">
                    <span className="font-medium text-ink">
                      {msg.role === "user" ? "You" : "Assistant"}
                    </span>
                    <Time value={msg.created_at} format="clock" />
                  </div>
                  <p className="max-w-prose whitespace-pre-wrap break-words text-ink">
                    {msg.content}
                  </p>
                  {msg.tool_calls.length > 0 && (
                    <ul className="mt-2 space-y-1 border-t border-line pt-2 text-xs text-ink-2">
                      {msg.tool_calls.map((tc, i) => (
                        <li key={`${tc.tool}-${i}`} className="flex flex-wrap items-center gap-2">
                          <Wrench className="h-3 w-3 text-ink-3" aria-hidden="true" />
                          <span className="font-mono text-ink">{tc.tool}</span>
                          <StatusBadge status={tc.status} />
                          <span className="text-ink-3">{tc.summary}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                  {msg.evidence.length > 0 && (
                    <div className="mt-2 border-t border-line pt-2">
                      <CitationList
                        ids={msg.evidence.map((e) => e.evidence_id)}
                        onOpen={(id) => onOpenEvidence(id, msg.evidence)}
                        label="Cited evidence"
                      />
                    </div>
                  )}
                </li>
              ))}
              {pending && (
                <li className="rounded-md border border-dashed border-line-strong bg-sunken p-3 text-sm text-ink-2">
                  <p className="font-medium text-ink">{pending}</p>
                  <p className="mt-1 text-xs text-ink-3" role="status">
                    Investigating evidence — this can take up to 60 seconds…
                  </p>
                </li>
              )}
            </ol>
          )}
        </div>

        {sendError && (
          <ErrorState
            title="Message not sent"
            {...sendError}
            onRetry={draft.trim() ? () => void send(draft) : undefined}
          />
        )}

        {!readOnly && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void send(draft);
            }}
            className="space-y-2 border-t border-line pt-3"
          >
            <Field label="Message">
              {(props) => (
                <textarea
                  {...props}
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  placeholder="Ask why errors spiked or what changed around incident start…"
                  disabled={pending !== null}
                  className={cx(controlClass, "h-auto min-h-16 py-1.5")}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                      e.preventDefault();
                      void send(draft);
                    }
                  }}
                />
              )}
            </Field>
            <div className="flex justify-end">
              <Button type="submit" variant="primary" disabled={pending !== null || !draft.trim()}>
                <Send className="h-3.5 w-3.5" aria-hidden="true" />
                {pending !== null ? "Waiting for reply…" : "Send"}
              </Button>
            </div>
          </form>
        )}
      </div>
    </Panel>
  );
}
