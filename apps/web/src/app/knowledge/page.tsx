"use client";

import React, { Suspense, useState } from "react";
import { Plus } from "lucide-react";
import { isAdmin, roleOf } from "@/lib/access";
import { apiClient } from "@/lib/api-client";
import { useAuth } from "@/lib/auth-context";
import { formatNumber, humanize, shortId } from "@/lib/format";
import { useQueryState } from "@/lib/query";
import { type ResourceError, toResourceError, useResource } from "@/lib/use-resource";
import type { KnowledgeChunk, KnowledgeSource, KnowledgeSourceType } from "@/types/api";
import { AppShell } from "@/components/AppShell";
import { EmptyState } from "@/components/EmptyState";
import { ErrorState } from "@/components/ErrorState";
import { LoadingState } from "@/components/LoadingState";
import { StatusBadge } from "@/components/StatusBadge";
import { Button } from "@/components/ui/Button";
import { SearchField, SelectField, TextField } from "@/components/ui/Field";
import { Dialog, Drawer } from "@/components/ui/Overlay";
import { Facts, Notice, Panel } from "@/components/ui/Panel";
import { SkeletonRows } from "@/components/ui/Skeleton";
import { Table, Td, Th } from "@/components/ui/Table";
import { Time } from "@/components/ui/Time";
import { notify } from "@/components/ui/Toast";

const TYPES: Array<{ value: KnowledgeSourceType; label: string }> = [
  { value: "runbook", label: "Runbook" },
  { value: "code", label: "Code" },
  { value: "architecture", label: "Architecture" },
  { value: "incident_report", label: "Incident report" },
];
const TYPE_OPTIONS = [{ value: "", label: "All categories" }, ...TYPES];
const typeLabel = (type: string) => TYPES.find((t) => t.value === type)?.label ?? humanize(type);
const inProgress = (source: KnowledgeSource) => source.status === "pending" || source.status === "indexing";

function lines(chunk: { line_start: number | null; line_end: number | null }): string {
  return chunk.line_start === null ? "" : `:${chunk.line_start}${chunk.line_end ? `–${chunk.line_end}` : ""}`;
}

function Chunk({ chunk, score }: { chunk: KnowledgeChunk; score?: number }) {
  return (
    <details className="group border-b border-line last:border-b-0">
      <summary className="px-4 py-2 -outline-offset-2 hover:bg-sunken">
        <span className="ml-1 inline-flex w-[calc(100%-1.5rem)] flex-wrap items-baseline justify-between gap-x-4 align-top">
          <span className="min-w-0 break-all font-mono text-xs text-ink">
            {chunk.path}
            <span className="text-ink-3">{lines(chunk)}</span>
          </span>
          <span className="num text-xs text-ink-3">
            {[chunk.heading ?? chunk.symbol, chunk.service_slug, score !== undefined ? `score ${score.toFixed(3)}` : null].filter(Boolean).join(" · ")}
          </span>
        </span>
        <span className="ml-5 mt-0.5 line-clamp-2 text-sm text-ink-2 group-open:hidden">{chunk.text}</span>
      </summary>
      <pre className="thin-scroll mx-4 mb-3 max-h-80 overflow-auto whitespace-pre-wrap break-words rounded border border-line bg-sunken p-3 font-mono text-xs leading-5 text-ink">{chunk.text}</pre>
    </details>
  );
}

function SourceDrawer({ projectId, source, onClose }: { projectId: string; source: KnowledgeSource; onClose: () => void }) {
  const detail = useResource(`${projectId}:${source.id}:${source.active_revision_id}`, () => apiClient.getKnowledgeSource(projectId, source.id));
  const active = detail.data?.revisions.find((r) => r.id === source.active_revision_id);
  return (
    <Drawer title={source.display_name} description={<span className="break-all font-mono">{source.uri}</span>} onClose={onClose}>
      {detail.error ? (
        <ErrorState title="Source detail unavailable" {...detail.error} onRetry={() => void detail.reload()} />
      ) : !detail.data ? (
        <LoadingState compact label="Loading source" />
      ) : (
        <div className="space-y-6">
          <Facts
            className="grid-cols-2"
            items={[
              { label: "Category", value: typeLabel(source.type) },
              { label: "Index", value: <StatusBadge status={source.status} /> },
              { label: "Chunks", value: formatNumber(active?.chunk_count) },
              { label: "Indexed", value: <Time value={active?.indexed_at} /> },
              { label: "Embedding model", value: active?.embedding_model ?? "Not recorded" },
              { label: "Vector size", value: formatNumber(active?.embedding_dim) },
            ]}
          />
          <section>
            <h3 className="mb-2 text-sm font-semibold text-ink">Revision history</h3>
            {detail.data.revisions.length === 0 ? (
              <p className="text-sm text-ink-3">This source has not been indexed yet.</p>
            ) : (
              <ul className="divide-y divide-line rounded border border-line">
                {detail.data.revisions.map((revision) => (
                  <li key={revision.id} className="px-3 py-2 text-sm">
                    <p className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-mono text-xs text-ink">{revision.revision}</span>
                      <StatusBadge status={revision.id === source.active_revision_id ? "active" : revision.status} />
                    </p>
                    <p className="num text-xs text-ink-3">
                      <Time value={revision.created_at} /> · {formatNumber(revision.chunk_count)} chunks · hash {shortId(revision.content_hash)}
                    </p>
                    {revision.error_message && <p className="mt-1 break-words text-xs text-critical">{revision.error_message}</p>}
                  </li>
                ))}
              </ul>
            )}
          </section>
          <section>
            <h3 className="mb-2 text-sm font-semibold text-ink">Indexed content</h3>
            {detail.data.chunks.length === 0 ? (
              <p className="text-sm text-ink-3">No chunks are stored for the active revision.</p>
            ) : (
              <div className="rounded border border-line">
                {detail.data.chunks.map((chunk) => (
                  <Chunk key={chunk.id} chunk={chunk} />
                ))}
              </div>
            )}
          </section>
        </div>
      )}
    </Drawer>
  );
}

function AddSource({ projectId, onClose, onAdded }: { projectId: string; onClose: () => void; onAdded: () => void }) {
  const [name, setName] = useState("");
  const [uri, setUri] = useState("");
  const [type, setType] = useState<KnowledgeSourceType>("runbook");
  const [invalid, setInvalid] = useState<{ name?: string; uri?: string }>({});
  const [error, setError] = useState<ResourceError | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const problems = { name: name.trim() ? undefined : "Enter a name.", uri: uri.trim() ? undefined : "Enter a repository path." };
    setInvalid(problems);
    if (problems.name || problems.uri) return;
    setBusy(true);
    setError(null);
    try {
      await apiClient.createKnowledgeSource(projectId, { type, uri: uri.trim(), display_name: name.trim() });
      notify("Source added. Indexing has started.");
      onAdded();
      onClose();
    } catch (err) {
      setError(toResourceError(err));
      setBusy(false);
    }
  };

  return (
    <Dialog title="Add knowledge source" description="Investigations can cite it once indexing finishes." onClose={onClose}>
      <form onSubmit={(e) => void submit(e)} noValidate className="space-y-4">
        {error && <ErrorState title="Source not added" {...error} />}
        <TextField label="Name" data-autofocus value={name} onChange={setName} error={invalid.name} placeholder="Payment runbook" />
        <SelectField label="Category" value={type} onChange={(value) => setType(value as KnowledgeSourceType)} options={TYPES} />
        <TextField label="Path" mono value={uri} onChange={setUri} error={invalid.uri} hint="Path inside the repository that the indexing worker can read." placeholder="simulation/fixtures/knowledge/payment-runbook.md" />
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={busy}>
            {busy ? "Adding…" : "Add source"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function RetrievalTest({ projectId, query, type, onQuery }: { projectId: string; query: string; type: string; onQuery: (q: string) => void }) {
  const results = useResource(query ? JSON.stringify([projectId, query, type]) : null, () =>
    apiClient.searchKnowledge(projectId, { q: query, limit: 15, source_type: type as KnowledgeSourceType | "" })
  );
  return (
    <Panel title="Search indexed content" description="Keyword search over active revisions, the lexical half of what an investigation retrieves" flush>
      <div className="border-b border-line p-3">
        <SearchField label="Search knowledge" placeholder="Try an error message, function name or service" value={query} onCommit={onQuery} />
      </div>
      {!query ? (
        <p className="px-4 py-5 text-sm text-ink-3">Search to see which passages an investigation could retrieve and cite.</p>
      ) : results.error ? (
        <div className="p-3">
          <ErrorState title="Search failed" {...results.error} onRetry={() => void results.reload()} />
        </div>
      ) : !results.data ? (
        <SkeletonRows rows={4} label="Searching" />
      ) : results.data.items.length === 0 ? (
        <EmptyState title="No passages match" description="Use words that appear in the source text. Keyword search does not match synonyms." />
      ) : (
        <div>
          {results.data.items.map((item) => (
            <Chunk key={item.id} chunk={item} score={item.score} />
          ))}
        </div>
      )}
    </Panel>
  );
}

function Knowledge() {
  const { status, user, selectedProject, selectedProjectId } = useAuth();
  const [params, setParams] = useQueryState();
  const [adding, setAdding] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [reindexing, setReindexing] = useState<string | null>(null);
  const [polling, setPolling] = useState(false);
  const admin = isAdmin(roleOf(selectedProject, user));
  const project = status === "authenticated" ? selectedProjectId : null;
  const type = params.get("type") ?? "";
  const query = params.get("q") ?? "";

  const sources = useResource(
    project,
    async () => {
      const items = await apiClient.listKnowledgeSources(project!);
      setPolling(items.some(inProgress));
      return items;
    },
    { pollMs: polling ? 5000 : null }
  );
  const visible = sources.data?.filter((source) => !type || source.type === type) ?? [];
  const open = sources.data?.find((source) => source.id === openId);

  const reindex = async (source: KnowledgeSource) => {
    setReindexing(source.id);
    try {
      await apiClient.reindexKnowledgeSource(source.id);
      notify(`Reindexing ${source.display_name}.`);
      await sources.reload();
    } catch (err) {
      notify(toResourceError(err).message, "critical");
    } finally {
      setReindexing(null);
    }
  };

  return (
    <AppShell
      title="Knowledge"
      subtitle="Runbooks, code and architecture notes that investigations can cite"
      actions={
        admin && project ? (
          <Button variant="primary" onClick={() => setAdding(true)}>
            <Plus className="h-4 w-4" aria-hidden="true" />
            Add source
          </Button>
        ) : undefined
      }
    >
      {!project ? (
        <EmptyState title="No project selected" description="Select a project to view its knowledge sources." />
      ) : (
        <div className="space-y-4">
          <Panel
            title="Sources"
            description={`Visible only to members of ${selectedProject?.name ?? "this project"}`}
            flush
            actions={<SelectField label="Category" hideLabel className="w-40" value={type} onChange={(value) => setParams({ type: value })} options={TYPE_OPTIONS} />}
          >
            {sources.error ? (
              <div className="p-3">
                <ErrorState title="Sources unavailable" {...sources.error} onRetry={() => void sources.reload()} />
              </div>
            ) : sources.loading ? (
              <SkeletonRows rows={4} label="Loading sources" />
            ) : visible.length === 0 ? (
              <EmptyState
                title={type ? "No sources in this category" : "No knowledge sources yet"}
                description={type ? "Choose another category." : "Investigations will rely on telemetry alone until a source is indexed."}
              />
            ) : (
              <Table label="Knowledge sources">
                <thead>
                  <tr>
                    <Th>Source</Th>
                    <Th>Category</Th>
                    <Th>Index</Th>
                    <Th className="hidden md:table-cell">Active revision</Th>
                    {visible.some((s) => typeof s.chunk_count === "number") && <Th align="right">Chunks</Th>}
                    {admin && (
                      <Th align="right">
                        <span className="sr-only">Actions</span>
                      </Th>
                    )}
                  </tr>
                </thead>
                <tbody>
                  {visible.map((source) => (
                    <tr key={source.id} className="hover:bg-sunken">
                      <Td className="min-w-48">
                        <button type="button" onClick={() => setOpenId(source.id)} className="rounded text-left font-medium text-ink hover:underline">
                          {source.display_name}
                        </button>
                        <span className="block break-all font-mono text-2xs text-ink-3">{source.uri}</span>
                      </Td>
                      <Td>{typeLabel(source.type)}</Td>
                      <Td>
                        <StatusBadge status={source.status} />
                        {source.status === "pending" && <span className="block text-2xs text-ink-3">Check the path if this does not finish</span>}
                      </Td>
                      <Td className="hidden font-mono text-xs md:table-cell">
                        <span title={source.active_revision_id ?? undefined}>{shortId(source.active_revision_id)}</span>
                      </Td>
                      {visible.some((s) => typeof s.chunk_count === "number") && <Td align="right">{formatNumber(source.chunk_count)}</Td>}
                      {admin && (
                        <Td align="right">
                          <Button size="sm" disabled={reindexing === source.id || source.status === "indexing"} onClick={() => void reindex(source)}>
                            Reindex
                          </Button>
                        </Td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
          </Panel>

          <RetrievalTest projectId={project} query={query} type={type} onQuery={(q) => setParams({ q })} />

          <Notice title="From source to citation">
            Each source is split into chunks and indexed under a revision. An investigation searches active revisions by keyword and by meaning, pins the revisions it used, and gives every passage it cites an evidence ID. Reindexing
            creates a new revision and leaves earlier citations intact.
          </Notice>
        </div>
      )}
      {adding && project && <AddSource projectId={project} onClose={() => setAdding(false)} onAdded={() => void sources.reload()} />}
      {open && project && <SourceDrawer projectId={project} source={open} onClose={() => setOpenId(null)} />}
    </AppShell>
  );
}

export default function KnowledgePage() {
  return (
    <Suspense>
      <Knowledge />
    </Suspense>
  );
}
