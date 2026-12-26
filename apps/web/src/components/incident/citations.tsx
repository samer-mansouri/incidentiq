"use client";

import React, { useState } from "react";

const VISIBLE = 6;

/** Model text repeats its citations inline; the interface shows them as links instead. */
export function stripCitations(text: string): string {
  return text.replace(/\s*\[\s*E\d+(?:\s*[,;]\s*E\d+)*\s*\]/g, "").trim();
}

export function CitationList({ ids, onOpen, label = "Evidence" }: { ids: string[]; onOpen: (id: string) => void; label?: string }) {
  const [expanded, setExpanded] = useState(false);
  if (ids.length === 0) return <span className="text-xs text-ink-3">No evidence cited</span>;
  const shown = expanded ? ids : ids.slice(0, VISIBLE);
  return (
    <span className="inline-flex flex-wrap items-center gap-1" role="group" aria-label={label}>
      {shown.map((id) => (
        <button
          key={id}
          type="button"
          onClick={() => onOpen(id)}
          className="num rounded-sm border border-line-strong bg-surface px-1.5 font-mono text-2xs leading-[1.125rem] text-accent hover:border-accent hover:bg-accent-soft"
        >
          {id}
        </button>
      ))}
      {ids.length > VISIBLE && (
        <button type="button" onClick={() => setExpanded((prev) => !prev)} className="rounded px-1 text-xs text-ink-3 hover:text-ink hover:underline">
          {expanded ? "Show fewer" : `${ids.length - VISIBLE} more`}
        </button>
      )}
    </span>
  );
}
