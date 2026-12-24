"use client";

import React, { useCallback, useEffect, useState } from "react";
import { BookOpen, Plus, RefreshCw, RotateCw, Search } from "lucide-react";
import { ApiClientError, apiClient } from "@/lib/api-client";
import { useAuth } from "@/lib/auth-context";
import type {
  KnowledgeSearchItem,
  KnowledgeSource,
  KnowledgeSourceType,
} from "@/types/api";
import { AppShell } from "@/components/AppShell";
import { EmptyState } from "@/components/EmptyState";
import { ErrorState } from "@/components/ErrorState";
import { LoadingState } from "@/components/LoadingState";
import { StatusBadge } from "@/components/StatusBadge";

const SOURCE_TYPES: KnowledgeSourceType[] = ["runbook", "code", "architecture", "incident_report"];

export default function KnowledgePage() {
  const { status: authStatus, selectedProjectId, selectedProject } = useAuth();

  const [sources, setSources] = useState<KnowledgeSource[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<{
    message: string;
    code?: string;
    correlationId?: string;
  } | null>(null);

  // Import form
  const [showImport, setShowImport] = useState(false);
  const [displayName, setDisplayName] = useState("");
  const [sourceType, setSourceType] = useState<KnowledgeSourceType>("runbook");
  const [uri, setUri] = useState("");
  const [serviceSlug, setServiceSlug] = useState("");
  const [revisionRef, setRevisionRef] = useState("");
  const [importing, setImporting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [reindexingId, setReindexingId] = useState<string | null>(null);

  // Search
  const [searchQuery, setSearchQuery] = useState("");
  const [searchService, setSearchService] = useState("");
  const [searchType, setSearchType] = useState<KnowledgeSourceType | "">("");
  const [searchResults, setSearchResults] = useState<KnowledgeSearchItem[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);

  const loadSources = useCallback(async () => {
    if (!selectedProjectId) {
      setSources([]);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const items = await apiClient.listKnowledgeSources(selectedProjectId);
      setSources(items);
    } catch (err) {
      if (err instanceof ApiClientError) {
        setError({
          message: err.message,
          code: err.code,
          correlationId: err.correlationId,
        });
      } else {
        setError({
          message: err instanceof Error ? err.message : "Failed to load knowledge sources.",
        });
      }
    } finally {
      setLoading(false);
    }
  }, [selectedProjectId]);

  useEffect(() => {
    if (authStatus === "authenticated") {
      void loadSources();
    }
  }, [authStatus, loadSources]);

  const handleImport = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedProjectId) return;
    if (!displayName.trim() || !uri.trim()) {
      setActionError("Display name and URI are required.");
      return;
    }

    setImporting(true);
    setActionError(null);
    try {
      await apiClient.createKnowledgeSource(selectedProjectId, {
        type: sourceType,
        display_name: displayName.trim(),
        uri: uri.trim(),
        service_slug: serviceSlug.trim() || undefined,
        revision_ref: revisionRef.trim() || undefined,
      });
      setDisplayName("");
      setUri("");
      setServiceSlug("");
      setRevisionRef("");
      setShowImport(false);
      await loadSources();
    } catch (err) {
      if (err instanceof ApiClientError) {
        setActionError(`${err.code}: ${err.message}`);
      } else {
        setActionError(err instanceof Error ? err.message : "Failed to import knowledge source.");
      }
    } finally {
      setImporting(false);
    }
  };

  const handleReindex = async (sourceId: string) => {
    setReindexingId(sourceId);
    setActionError(null);
    try {
      await apiClient.reindexKnowledgeSource(sourceId);
      await loadSources();
    } catch (err) {
      if (err instanceof ApiClientError) {
        setActionError(`${err.code}: ${err.message}`);
      } else {
        setActionError(err instanceof Error ? err.message : "Failed to reindex source.");
      }
    } finally {
      setReindexingId(null);
    }
  };

  const handleSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedProjectId) return;
    const q = searchQuery.trim();
    if (!q) {
      setSearchError("Enter a search query.");
      return;
    }

    setSearching(true);
    setSearchError(null);
    try {
      const res = await apiClient.searchKnowledge(selectedProjectId, {
        q,
        service_slug: searchService.trim() || undefined,
        source_type: searchType || undefined,
        limit: 15,
      });
      setSearchResults(res.items);
    } catch (err) {
      if (err instanceof ApiClientError) {
        setSearchError(`${err.code}: ${err.message}`);
      } else {
        setSearchError(err instanceof Error ? err.message : "Knowledge search failed.");
      }
    } finally {
      setSearching(false);
    }
  };

  return (
    <AppShell
      title="Knowledge Sources"
      subtitle={
        selectedProject
          ? `Runbooks, architecture docs, and indexed chunks for ${selectedProject.name}`
          : "Select a project to manage knowledge sources."
      }
    >
      {!selectedProjectId ? (
        <EmptyState
          title="No project selected"
          description="Select a project to view, import, reindex, and search knowledge sources."
        />
      ) : (
        <div className="space-y-6">
          {actionError && (
            <ErrorState title="Knowledge action failed" message={actionError} />
          )}

          {/* Source Catalog Header */}
          <section aria-labelledby="sources-catalog-heading" className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 id="sources-catalog-heading" className="text-base font-semibold text-slate-950">
                Source Catalog
              </h2>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void loadSources()}
                  className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-100"
                >
                  <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                  Refresh
                </button>
                <button
                  type="button"
                  onClick={() => setShowImport((prev) => !prev)}
                  className="inline-flex items-center gap-1.5 rounded-md bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800"
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  {showImport ? "Cancel Import" : "Import Source"}
                </button>
              </div>
            </div>

            {showImport && (
              <form
                onSubmit={(e) => void handleImport(e)}
                className="rounded-lg border border-slate-300 bg-white p-4 space-y-3"
              >
                <h3 className="text-sm font-semibold text-slate-950">Import Knowledge Source</h3>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  <div>
                    <label
                      htmlFor="kb-display-name"
                      className="block text-xs font-medium text-slate-700"
                    >
                      Display Name
                    </label>
                    <input
                      id="kb-display-name"
                      type="text"
                      required
                      value={displayName}
                      onChange={(e) => setDisplayName(e.target.value)}
                      placeholder="Payment Service Runbook"
                      className="mt-1 w-full rounded-md border border-slate-300 px-2.5 py-1.5 text-sm text-slate-900"
                    />
                  </div>
                  <div>
                    <label htmlFor="kb-type" className="block text-xs font-medium text-slate-700">
                      Source Type
                    </label>
                    <select
                      id="kb-type"
                      value={sourceType}
                      onChange={(e) => setSourceType(e.target.value as KnowledgeSourceType)}
                      className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900"
                    >
                      {SOURCE_TYPES.map((t) => (
                        <option key={t} value={t}>
                          {t}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label htmlFor="kb-uri" className="block text-xs font-medium text-slate-700">
                      URI / Path
                    </label>
                    <input
                      id="kb-uri"
                      type="text"
                      required
                      value={uri}
                      onChange={(e) => setUri(e.target.value)}
                      placeholder="simulation/fixtures/knowledge/payment-runbook.md"
                      className="mt-1 w-full rounded-md border border-slate-300 px-2.5 py-1.5 font-mono text-sm text-slate-900"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="kb-service-slug"
                      className="block text-xs font-medium text-slate-700"
                    >
                      Service Slug (optional)
                    </label>
                    <input
                      id="kb-service-slug"
                      type="text"
                      value={serviceSlug}
                      onChange={(e) => setServiceSlug(e.target.value)}
                      placeholder="payment"
                      className="mt-1 w-full rounded-md border border-slate-300 px-2.5 py-1.5 font-mono text-sm text-slate-900"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="kb-revision"
                      className="block text-xs font-medium text-slate-700"
                    >
                      Revision Ref (optional)
                    </label>
                    <input
                      id="kb-revision"
                      type="text"
                      value={revisionRef}
                      onChange={(e) => setRevisionRef(e.target.value)}
                      placeholder="main"
                      className="mt-1 w-full rounded-md border border-slate-300 px-2.5 py-1.5 font-mono text-sm text-slate-900"
                    />
                  </div>
                </div>
                <div className="flex justify-end">
                  <button
                    type="submit"
                    disabled={importing}
                    className="rounded-md bg-slate-900 px-4 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
                  >
                    {importing ? "Importing..." : "Submit Source"}
                  </button>
                </div>
              </form>
            )}

            {loading ? (
              <LoadingState compact label="Loading knowledge sources" />
            ) : error ? (
              <ErrorState
                title="Failed to load knowledge sources"
                message={error.message}
                code={error.code}
                correlationId={error.correlationId}
                onRetry={() => void loadSources()}
              />
            ) : sources.length === 0 ? (
              <EmptyState
                title="No knowledge sources"
                description="Import a runbook, architecture doc, or code source to index it for investigations."
              />
            ) : (
              <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
                <table className="min-w-full divide-y divide-slate-200 text-left text-sm">
                  <thead className="bg-slate-50 text-xs font-semibold uppercase tracking-wide text-slate-600">
                    <tr>
                      <th scope="col" className="px-4 py-3">
                        Source
                      </th>
                      <th scope="col" className="px-4 py-3">
                        Type
                      </th>
                      <th scope="col" className="px-4 py-3">
                        Status
                      </th>
                      <th scope="col" className="px-4 py-3">
                        Pinned Revision
                      </th>
                      <th scope="col" className="px-4 py-3">
                        Chunks
                      </th>
                      <th scope="col" className="px-4 py-3">
                        Actions
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200">
                    {sources.map((source) => (
                      <tr key={source.id} className="hover:bg-slate-50">
                        <td className="px-4 py-3">
                          <p className="font-medium text-slate-950">{source.display_name}</p>
                          <p className="mt-0.5 break-all font-mono text-xs text-slate-500">
                            {source.uri}
                          </p>
                        </td>
                        <td className="whitespace-nowrap px-4 py-3 font-mono text-xs text-slate-700">
                          {source.type}
                        </td>
                        <td className="whitespace-nowrap px-4 py-3">
                          <StatusBadge status={source.status} />
                        </td>
                        <td className="whitespace-nowrap px-4 py-3 font-mono text-xs text-slate-700">
                          {source.active_revision_id ?? "—"}
                        </td>
                        <td className="whitespace-nowrap px-4 py-3 font-mono text-xs text-slate-700">
                          {typeof source.chunk_count === "number" ? source.chunk_count : "—"}
                        </td>
                        <td className="whitespace-nowrap px-4 py-3">
                          <button
                            type="button"
                            disabled={reindexingId === source.id}
                            onClick={() => void handleReindex(source.id)}
                            className="inline-flex items-center gap-1 rounded border border-slate-300 bg-white px-2.5 py-1 text-xs font-semibold text-slate-800 hover:bg-slate-100 disabled:opacity-50"
                          >
                            <RotateCw className="h-3 w-3" aria-hidden="true" />
                            {reindexingId === source.id ? "Reindexing..." : "Reindex"}
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* Knowledge Search */}
          <section aria-labelledby="kb-search-heading" className="space-y-3">
            <h2
              id="kb-search-heading"
              className="flex items-center gap-2 text-base font-semibold text-slate-950"
            >
              <BookOpen className="h-4 w-4 text-slate-700" aria-hidden="true" />
              <span>Search Indexed Knowledge</span>
            </h2>

            <form
              onSubmit={(e) => void handleSearch(e)}
              className="rounded-lg border border-slate-200 bg-white p-4"
            >
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
                <div className="sm:col-span-2">
                  <label htmlFor="kb-search-q" className="block text-xs font-medium text-slate-700">
                    Query
                  </label>
                  <div className="relative mt-1">
                    <Search
                      className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-slate-400"
                      aria-hidden="true"
                    />
                    <input
                      id="kb-search-q"
                      type="search"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder="Search runbooks, error codes, or procedures..."
                      className="w-full rounded-md border border-slate-300 py-1.5 pl-8 pr-3 text-sm text-slate-900"
                    />
                  </div>
                </div>
                <div>
                  <label
                    htmlFor="kb-search-service"
                    className="block text-xs font-medium text-slate-700"
                  >
                    Service Filter
                  </label>
                  <input
                    id="kb-search-service"
                    type="text"
                    value={searchService}
                    onChange={(e) => setSearchService(e.target.value)}
                    placeholder="payment"
                    className="mt-1 w-full rounded-md border border-slate-300 px-2.5 py-1.5 font-mono text-sm text-slate-900"
                  />
                </div>
                <div>
                  <label
                    htmlFor="kb-search-type"
                    className="block text-xs font-medium text-slate-700"
                  >
                    Type Filter
                  </label>
                  <select
                    id="kb-search-type"
                    value={searchType}
                    onChange={(e) => setSearchType(e.target.value as KnowledgeSourceType | "")}
                    className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900"
                  >
                    <option value="">All types</option>
                    {SOURCE_TYPES.map((t) => (
                      <option key={t} value={t}>
                        {t}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <div className="mt-3 flex justify-end">
                <button
                  type="submit"
                  disabled={searching}
                  className="rounded-md bg-slate-900 px-4 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
                >
                  {searching ? "Searching..." : "Search Knowledge"}
                </button>
              </div>
            </form>

            {searchError && <ErrorState title="Search failed" message={searchError} />}

            {searchResults !== null &&
              (searchResults.length === 0 ? (
                <EmptyState
                  title="No matching chunks"
                  description="No indexed knowledge chunks matched your query."
                />
              ) : (
                <div className="space-y-2">
                  {searchResults.map((chunk) => (
                    <article
                      key={chunk.id}
                      className="rounded-lg border border-slate-200 bg-white p-4"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2 font-mono text-xs">
                          <span className="font-semibold text-slate-900">{chunk.path}</span>
                          {chunk.line_start !== null && (
                            <span className="text-slate-600">
                              L{chunk.line_start}
                              {chunk.line_end !== null ? `–${chunk.line_end}` : ""}
                            </span>
                          )}
                          <span className="rounded bg-slate-100 px-1.5 py-0.5 text-slate-700">
                            {chunk.source_type}
                          </span>
                          {chunk.service_slug && (
                            <span className="rounded bg-slate-100 px-1.5 py-0.5 text-slate-700">
                              {chunk.service_slug}
                            </span>
                          )}
                        </div>
                        <span className="font-mono text-xs text-slate-500">
                          score: {chunk.score.toFixed(3)} • rev: {chunk.revision_id}
                        </span>
                      </div>
                      {(chunk.heading || chunk.symbol) && (
                        <p className="mt-1 text-xs font-medium text-slate-700">
                          {chunk.heading ?? chunk.symbol}
                        </p>
                      )}
                      <pre className="mt-2 whitespace-pre-wrap rounded border border-slate-200 bg-slate-50 p-2.5 font-mono text-xs text-slate-800">
                        {chunk.text}
                      </pre>
                    </article>
                  ))}
                </div>
              ))}
          </section>
        </div>
      )}
    </AppShell>
  );
}
