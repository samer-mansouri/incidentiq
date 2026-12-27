"use client";

import React, { useMemo, useState } from "react";
import Link from "next/link";
import { AlertTriangle, CheckCircle2, CircleDashed } from "lucide-react";
import { formatDuration, formatNumber, formatPercent, humanize } from "@/lib/format";
import type { Topology, TopologyEdge, TopologyNode } from "@/types/api";
import { buttonClass } from "@/components/ui/Button";
import { Facts, Panel } from "@/components/ui/Panel";
import { Table, Td, Th } from "@/components/ui/Table";
import { cx } from "@/components/ui/cx";

/** Height of the free lane that a link takes when it passes a column. */
const LANE = 16;
const NODE = { width: 172, height: 68, gapX: 100, gapY: 28, pad: 20 };

function computeRanks(topology: Topology): Map<string, number> {
  const ranks = new Map(topology.nodes.map((n) => [n.id, 0]));
  for (let pass = 1; pass < topology.nodes.length; pass++) {
    let changed = false;
    for (const edge of topology.edges) {
      const next = (ranks.get(edge.from) ?? 0) + 1;
      if (next > (ranks.get(edge.to) ?? 0) && next < topology.nodes.length) {
        ranks.set(edge.to, next);
        changed = true;
      }
    }
    if (!changed) break;
  }
  return ranks;
}

function errorShare(calls: number, errors: number): number | null {
  return calls > 0 ? errors / calls : null;
}

function edgeTone(edge: TopologyEdge): { stroke: string; marker: string; label: string; severity: "declared" | "ok" | "warn" | "bad" } {
  if (edge.basis === "declared") {
    return { stroke: "rgb(var(--ink-3))", marker: "declared", label: "declared", severity: "declared" };
  }
  const share = errorShare(edge.calls, edge.errors) ?? 0;
  if (share >= 0.05) {
    return { stroke: "var(--chart-critical)", marker: "bad", label: `! ${formatPercent(share, 0)}`, severity: "bad" };
  }
  if (share > 0) {
    return { stroke: "var(--chart-warning)", marker: "warn", label: `~ ${formatPercent(share, 0)}`, severity: "warn" };
  }
  return { stroke: "rgb(var(--ink-2))", marker: "ok", label: formatNumber(edge.calls), severity: "ok" };
}

type Point = { x: number; y: number };

/** A link through its lanes. The label sits on the first part, where links to one target are still apart. */
function edgePath(from: Point, to: Point, lanes: Point[]): { d: string; midX: number; midY: number } {
  let at = { x: from.x + NODE.width, y: from.y + NODE.height / 2 };
  let d = `M${at.x} ${at.y}`;
  let label: Point | null = null;
  const curveTo = (x: number, y: number) => {
    const bend = Math.max(32, Math.abs(x - at.x) / 2);
    d += `C${at.x + bend} ${at.y} ${x - bend} ${y} ${x} ${y}`;
    label ??= { x: (at.x + x) / 2, y: (at.y + y) / 2 };
  };
  for (const lane of lanes) {
    curveTo(lane.x, lane.y);
    at = { x: lane.x + NODE.width, y: lane.y };
    d += `L${at.x} ${at.y}`;
  }
  curveTo(to.x - 4, to.y + NODE.height / 2);
  const mid = label ?? at;
  return { d, midX: mid.x, midY: mid.y };
}

/** Moves labels down until none covers another one. */
function spreadLabels(labels: Array<Point & { key: string }>): Map<string, Point> {
  const placed = new Map<string, Point>();
  for (const { key, x, y } of [...labels].sort((a, b) => a.y - b.y)) {
    const near = () => [...placed.values()].filter((p) => Math.abs(p.x - x) < 60 && Math.abs(p.y - at) < 20);
    let at = y;
    for (let hit = near(); hit.length > 0; hit = near()) at = Math.max(...hit.map((p) => p.y)) + 20;
    placed.set(key, { x, y: at });
  }
  return placed;
}

function EdgeCue({ edge }: { edge: TopologyEdge }) {
  const tone = edgeTone(edge);
  if (tone.severity === "declared") {
    return (
      <span className="inline-flex items-center gap-1 text-xs text-ink-3">
        <CircleDashed className="h-3.5 w-3.5" aria-hidden="true" />
        Declared only
      </span>
    );
  }
  if (tone.severity === "bad" || tone.severity === "warn") {
    return (
      <span
        className={cx(
          "num inline-flex items-center gap-1 text-xs font-medium",
          tone.severity === "bad" ? "text-critical" : "text-warning"
        )}
      >
        <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
        {formatPercent(errorShare(edge.calls, edge.errors), 1)} errors
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 text-xs text-ok">
      <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
      No errors
    </span>
  );
}

export interface TopologyViewProps {
  topology: Topology;
}

export function TopologyView({ topology }: TopologyViewProps) {
  const [mode, setMode] = useState<"graph" | "table">("graph");
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [selectedEdgeKey, setSelectedEdgeKey] = useState<string | null>(null);

  const layout = useMemo(() => {
    const ranks = computeRanks(topology);
    const columns: TopologyNode[][] = [];
    for (const node of topology.nodes) {
      const rank = ranks.get(node.id) ?? 0;
      (columns[rank] ??= []).push(node);
    }
    const filled = columns.filter(Boolean);
    const columnOf = new Map(filled.flatMap((col, c) => col.map((n) => [n.id, c] as const)));
    // Links to the same target share one lane in every column they pass, so none runs behind a box.
    const laneTargets = filled.map((_, c) => [
      ...new Set(
        topology.edges
          .filter((e) => (columnOf.get(e.from) ?? c) < c && (columnOf.get(e.to) ?? c) > c)
          .map((e) => e.to)
      ),
    ]);
    const heights = filled.map(
      (col, c) =>
        col.length * (NODE.height + NODE.gapY) + (laneTargets[c]?.length ?? 0) * (LANE + NODE.gapY) - NODE.gapY
    );
    const height = Math.max(160, ...heights.map((h) => h + NODE.pad * 2));
    const width = Math.max(320, filled.length * (NODE.width + NODE.gapX) - NODE.gapX + NODE.pad * 2);
    const positions = new Map<string, Point>();
    const lanes = new Map<string, Point[]>();
    filled.forEach((col, c) => {
      const x = NODE.pad + c * (NODE.width + NODE.gapX);
      let y = (height - (heights[c] ?? 0)) / 2;
      for (const node of col) {
        positions.set(node.id, { x, y });
        y += NODE.height + NODE.gapY;
      }
      for (const target of laneTargets[c] ?? []) {
        lanes.set(target, [...(lanes.get(target) ?? []), { x, y: y + LANE / 2 }]);
        y += LANE + NODE.gapY;
      }
    });
    return { positions, lanes, width, height };
  }, [topology]);

  const busiest = Math.max(1, ...topology.edges.map((e) => e.calls));
  const edges = topology.edges.flatMap((edge) => {
    const a = layout.positions.get(edge.from);
    const b = layout.positions.get(edge.to);
    if (!a || !b) return [];
    const lanes = (layout.lanes.get(edge.to) ?? []).filter((lane) => lane.x > a.x && lane.x < b.x);
    return [{ edge, key: `${edge.from}>${edge.to}`, ...edgePath(a, b, lanes) }];
  });
  const labels = spreadLabels(edges.map(({ key, midX, midY }) => ({ key, x: midX, y: midY })));
  const selectedNode = topology.nodes.find((n) => n.id === selectedNodeId) ?? null;
  const selectedEdge =
    topology.edges.find((e) => `${e.from}>${e.to}` === selectedEdgeKey) ?? null;

  const pickNode = (id: string) => {
    setSelectedEdgeKey(null);
    setSelectedNodeId((prev) => (prev === id ? null : id));
  };

  const pickEdge = (edge: TopologyEdge) => {
    const key = `${edge.from}>${edge.to}`;
    setSelectedNodeId(null);
    setSelectedEdgeKey((prev) => (prev === key ? null : key));
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-ink-3">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <span className="inline-flex items-center gap-1.5">
            <span aria-hidden="true" className="inline-block h-0.5 w-5 bg-ink-2" />
            Observed calls, no errors
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span aria-hidden="true" className="inline-block h-0.5 w-5" style={{ background: "var(--chart-warning)" }} />
            ~ &lt;5% errors
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span aria-hidden="true" className="inline-block h-0.5 w-5" style={{ background: "var(--chart-critical)" }} />
            ! ≥5% errors
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span aria-hidden="true" className="inline-block h-0 w-5 border-t-2 border-dashed border-ink-3" />
            Declared only (dashed)
          </span>
        </div>
        <div className="hidden gap-1 sm:inline-flex" role="group" aria-label="Topology view mode">
          <button
            type="button"
            aria-pressed={mode === "graph"}
            onClick={() => setMode("graph")}
            className={cx(
              "rounded border px-2.5 py-1 font-medium",
              mode === "graph"
                ? "border-accent bg-accent-soft text-accent"
                : "border-line-strong bg-surface text-ink-2 hover:text-ink"
            )}
          >
            Graph
          </button>
          <button
            type="button"
            aria-pressed={mode === "table"}
            onClick={() => setMode("table")}
            className={cx(
              "rounded border px-2.5 py-1 font-medium",
              mode === "table"
                ? "border-accent bg-accent-soft text-accent"
                : "border-line-strong bg-surface text-ink-2 hover:text-ink"
            )}
          >
            Table
          </button>
        </div>
      </div>

      {/* Desktop graph view; mobile (375 px) automatically switches to list/table */}
      {mode === "graph" && (
        <div className="hidden sm:block">
          <div
            className="thin-scroll overflow-x-auto rounded-md border border-line bg-surface p-2"
            role="region"
            aria-label="Service topology graph"
            tabIndex={0}
          >
            <svg
              width={layout.width}
              height={layout.height}
              viewBox={`0 0 ${layout.width} ${layout.height}`}
              className="mx-auto block"
              aria-label="Observed and declared service dependencies"
            >
              <defs>
                {(
                  [
                    ["ok", "rgb(var(--ink-2))"],
                    ["warn", "var(--chart-warning)"],
                    ["bad", "var(--chart-critical)"],
                    ["declared", "rgb(var(--ink-3))"],
                  ] as const
                ).map(([name, fill]) => (
                  <marker
                    key={name}
                    id={`topo-arrow-${name}`}
                    viewBox="0 0 8 8"
                    refX="7"
                    refY="4"
                    markerWidth="7"
                    markerHeight="7"
                    markerUnits="userSpaceOnUse"
                    orient="auto"
                  >
                    <path d="M0 0L8 4L0 8Z" fill={fill} />
                  </marker>
                ))}
              </defs>

              {edges.map(({ edge, key, d }) => {
                const { x: midX, y: midY } = labels.get(key)!;
                const tone = edgeTone(edge);
                const isSelected = selectedEdgeKey === key;
                const width =
                  edge.basis === "declared"
                    ? 1.5
                    : 1.5 + (edge.calls / busiest) * 2.5;
                return (
                  <g
                    key={key}
                    role="button"
                    tabIndex={0}
                    data-edge={key}
                    data-basis={edge.basis}
                    aria-label={`${edge.from} to ${edge.to}, ${edge.basis === "declared" ? "declared only" : `${edge.calls} calls, ${edge.errors} errors`}`}
                    onClick={() => pickEdge(edge)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        pickEdge(edge);
                      }
                    }}
                    className="cursor-pointer focus:outline-none"
                  >
                    <path d={d} fill="none" stroke="transparent" strokeWidth={14} />
                    <path
                      d={d}
                      fill="none"
                      stroke={tone.stroke}
                      strokeWidth={isSelected ? width + 1.5 : width}
                      strokeDasharray={edge.basis === "declared" ? "5 4" : undefined}
                      markerEnd={`url(#topo-arrow-${tone.marker})`}
                    />
                    <rect
                      x={midX - 28}
                      y={midY - 9}
                      width={56}
                      height={18}
                      rx={3}
                      className="fill-surface stroke-line"
                      strokeWidth={isSelected ? 1.5 : 1}
                    />
                    <text
                      x={midX}
                      y={midY + 3.5}
                      textAnchor="middle"
                      className="num text-[10px] font-medium"
                      fill={
                        tone.severity === "bad"
                          ? "var(--chart-critical)"
                          : tone.severity === "warn"
                            ? "var(--chart-warning)"
                            : "rgb(var(--ink-2))"
                      }
                    >
                      {tone.label}
                    </text>
                  </g>
                );
              })}

              {topology.nodes.map((node) => {
                const pos = layout.positions.get(node.id)!;
                const isSelected = selectedNodeId === node.id;
                const share = errorShare(node.requests, node.errors);
                // A store sends no telemetry of its own, so its load is what its callers recorded.
                const callers = topology.edges.filter((e) => e.to === node.id);
                const incoming = callers.reduce((sum, e) => sum + e.calls, 0);
                const incomingErrors = callers.reduce((sum, e) => sum + e.errors, 0);
                return (
                  <g
                    key={node.id}
                    role="button"
                    tabIndex={0}
                    aria-label={`${node.id} (${node.kind}), ${node.requests} requests, ${node.errors} errors`}
                    onClick={() => pickNode(node.id)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        pickNode(node.id);
                      }
                    }}
                    className="cursor-pointer focus:outline-none"
                  >
                    <rect
                      x={pos.x}
                      y={pos.y}
                      width={NODE.width}
                      height={NODE.height}
                      rx={5}
                      className="fill-surface"
                      stroke={
                        isSelected
                          ? "rgb(var(--accent))"
                          : node.errors > 0
                            ? "var(--chart-critical)"
                            : "rgb(var(--line-strong))"
                      }
                      strokeWidth={isSelected ? 2 : 1.25}
                    />
                    <text
                      x={pos.x + 12}
                      y={pos.y + 22}
                      className="fill-ink text-[13px] font-semibold"
                    >
                      {node.id.length > 20 ? `${node.id.slice(0, 19)}…` : node.id}
                    </text>
                    <text x={pos.x + 12} y={pos.y + 39} className="fill-ink-3 text-[10px]">
                      {humanize(node.kind)}
                    </text>
                    <text
                      x={pos.x + 12}
                      y={pos.y + 56}
                      className="num text-[11px]"
                      fill={node.errors > 0 ? "var(--chart-critical)" : "rgb(var(--ink-2))"}
                    >
                      {node.kind === "service"
                        ? `${formatNumber(node.requests)} req${share !== null ? ` · ${formatPercent(share, 0)} err` : ""}`
                        : `${formatNumber(incoming)} calls${incoming > 0 ? ` · ${formatPercent(incomingErrors / incoming, 0)} err` : ""}`}
                    </text>
                  </g>
                );
              })}
            </svg>
          </div>
        </div>
      )}

      {/* Selected node or edge detail */}
      {selectedNode && (
        <Panel
          title={selectedNode.id}
          description={`Node · ${humanize(selectedNode.kind)}`}
          actions={
            <>
              <Link
                href={`/evidence?service=${encodeURIComponent(selectedNode.id)}`}
                className={buttonClass("secondary", "sm")}
              >
                Logs
              </Link>
              <Link
                href={`/evidence?view=traces&service=${encodeURIComponent(selectedNode.id)}`}
                className={buttonClass("secondary", "sm")}
              >
                Traces
              </Link>
            </>
          }
        >
          <Facts
            className="grid-cols-2 sm:grid-cols-4"
            items={[
              { label: "Requests", value: formatNumber(selectedNode.requests) },
              { label: "Errors", value: formatNumber(selectedNode.errors) },
              {
                label: "Error share",
                value: formatPercent(errorShare(selectedNode.requests, selectedNode.errors), 1),
              },
              { label: "p95 latency", value: formatDuration(selectedNode.p95_ms) },
            ]}
          />
        </Panel>
      )}

      {selectedEdge && (
        <Panel
          title={`${selectedEdge.from} → ${selectedEdge.to}`}
          description={selectedEdge.basis === "declared" ? "Declared dependency (no calls observed)" : "Observed in trace spans"}
          actions={
            <>
              <Link
                href={`/evidence?service=${encodeURIComponent(selectedEdge.from)}`}
                className={buttonClass("secondary", "sm")}
              >
                Caller logs
              </Link>
              <Link
                href={`/evidence?view=traces&service=${encodeURIComponent(selectedEdge.from)}`}
                className={buttonClass("secondary", "sm")}
              >
                Traces
              </Link>
            </>
          }
        >
          <Facts
            className="grid-cols-2 sm:grid-cols-4"
            items={[
              { label: "Basis", value: <EdgeCue edge={selectedEdge} /> },
              { label: "Calls", value: formatNumber(selectedEdge.calls) },
              { label: "Errors", value: formatNumber(selectedEdge.errors) },
              { label: "p95 latency", value: formatDuration(selectedEdge.p95_ms) },
            ]}
          />
        </Panel>
      )}

      {/* Table alternative: always visible on mobile (<sm), or when toggled on desktop */}
      <div className={cx(mode === "table" ? "block" : "sm:hidden", "space-y-4")}>
        <Panel title="Dependencies" flush>
          <Table label="Topology dependencies">
            <thead>
              <tr>
                <Th>From</Th>
                <Th>To</Th>
                <Th>Status</Th>
                <Th align="right">Calls</Th>
                <Th align="right">Errors</Th>
                <Th align="right">p95</Th>
              </tr>
            </thead>
            <tbody>
              {topology.edges.length === 0 ? (
                <tr>
                  <Td colSpan={6} className="py-4 text-center text-ink-3">
                    No dependencies recorded in this range.
                  </Td>
                </tr>
              ) : (
                topology.edges.map((edge) => {
                  const key = `${edge.from}>${edge.to}`;
                  return (
                    <tr key={key} className="hover:bg-sunken">
                      <Td>
                        <button
                          type="button"
                          onClick={() => pickEdge(edge)}
                          className="rounded font-mono text-xs text-accent hover:underline"
                        >
                          {edge.from}
                        </button>
                      </Td>
                      <Td className="font-mono text-xs">{edge.to}</Td>
                      <Td>
                        <EdgeCue edge={edge} />
                      </Td>
                      <Td align="right">{formatNumber(edge.calls)}</Td>
                      <Td align="right">{formatNumber(edge.errors)}</Td>
                      <Td align="right">{formatDuration(edge.p95_ms)}</Td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </Table>
        </Panel>

        <Panel title="Nodes" flush>
          <Table label="Topology nodes">
            <thead>
              <tr>
                <Th>Node</Th>
                <Th>Kind</Th>
                <Th align="right">Requests</Th>
                <Th align="right">Errors</Th>
                <Th align="right">p95</Th>
              </tr>
            </thead>
            <tbody>
              {topology.nodes.map((node) => (
                <tr key={node.id} className="hover:bg-sunken">
                  <Td>
                    <button
                      type="button"
                      onClick={() => pickNode(node.id)}
                      className="rounded font-mono text-xs text-accent hover:underline"
                    >
                      {node.id}
                    </button>
                  </Td>
                  <Td>{humanize(node.kind)}</Td>
                  <Td align="right">{formatNumber(node.requests)}</Td>
                  <Td align="right">{formatNumber(node.errors)}</Td>
                  <Td align="right">{formatDuration(node.p95_ms)}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        </Panel>
      </div>
    </div>
  );
}
