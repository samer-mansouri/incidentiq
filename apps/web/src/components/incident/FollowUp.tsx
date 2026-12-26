"use client";

import React, { useState } from "react";
import { apiClient } from "@/lib/api-client";
import { type ResourceError, toResourceError } from "@/lib/use-resource";
import type { FollowUpQuestionResponse } from "@/types/api";
import { ErrorState } from "@/components/ErrorState";
import { CitationList } from "@/components/incident/citations";
import { Button } from "@/components/ui/Button";
import { TextField } from "@/components/ui/Field";
import { Panel } from "@/components/ui/Panel";

export function FollowUp({ incidentId, onOpen }: { incidentId: string; onOpen: (id: string) => void }) {
  const [question, setQuestion] = useState("");
  const [history, setHistory] = useState<Array<{ question: string; response: FollowUpQuestionResponse }>>([]);
  const [error, setError] = useState<ResourceError | null>(null);
  const [busy, setBusy] = useState(false);

  const ask = async (event: React.FormEvent) => {
    event.preventDefault();
    const text = question.trim();
    if (!text) return;
    setBusy(true);
    setError(null);
    try {
      const response = await apiClient.askIncidentQuestion(incidentId, text);
      setHistory((prev) => [...prev, { question: text, response }]);
      setQuestion("");
    } catch (err) {
      setError(toResourceError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel title="Ask the evidence" description="Answers come from evidence already collected for this incident">
      <div aria-live="polite">
        {history.length > 0 && (
          <ul className="mb-4 space-y-4">
            {history.map((item, i) => (
              <li key={i} className="text-sm">
                <p className="font-medium text-ink">{item.question}</p>
                <p className="mt-1 max-w-prose whitespace-pre-wrap break-words text-ink-2">{item.response.answer}</p>
                <div className="mt-1.5">
                  {item.response.grounded === false ? (
                    <span className="text-xs text-warning">No matching evidence was found for this question.</span>
                  ) : (
                    <CitationList ids={item.response.citations ?? []} onOpen={onOpen} />
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
      {error && (
        <div className="mb-3">
          <ErrorState title="Question not answered" {...error} />
        </div>
      )}
      <form onSubmit={(e) => void ask(e)} className="flex items-end gap-2">
        <TextField label="Ask a follow-up question" value={question} onChange={setQuestion} placeholder="When did the first failure occur?" className="min-w-0 flex-1" />
        <Button type="submit" disabled={busy || !question.trim()}>
          {busy ? "Asking…" : "Ask"}
        </Button>
      </form>
    </Panel>
  );
}
