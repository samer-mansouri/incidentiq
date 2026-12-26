"use client";

import React, { useMemo } from "react";
import { formatDuration, formatNumber, formatPercent } from "@/lib/format";
import { type ServiceTopology, topologyRanks } from "@/lib/trace";
import { Table, Td, Th } from "@/components/ui/Table";
import { cx } from "@/components/ui/cx";

const NODE = { width: 164, height: 64, gapX: 84, gapY: 26, pad: 16 };

export interface ServiceGraphProps {
  topology: ServiceTopology;
  selected?: string | null;
  onSelect?: (service: string) => void;
}

interface Point {
  x: number;
  y: number;
}

/** Curve between two nodes that passes through the gaps of any column it crosses. */
function edgePath(from: Point, to: Point, columns: Point[][]): string {
  const start = { x: from.x + NODE.width, y: from.y + NODE.height / 2 };
  const end = { x: to.x - 2, y: to.y + NODE.height / 2 };
  let at = start;
  let path = `M${start.x} ${start.y}`;
  const curveTo = (x: number, y: number) => {
    const bend = Math.max(24, (x - at.x) / 2);
    path += `C${at.x + bend} ${at.y} ${x - bend} ${y} ${x} ${y}`;
  };
  for (const column of columns.filter((nodes) => nodes[0]!.x > from.x && nodes[0]!.x < to.x)) {
    const left = column[0]!.x;
    const direct = start.y + ((end.y - start.y) * (left + NODE.width / 2 - start.x)) / (end.x - start.x);
    const gaps = [column[0]!.y - NODE.gapY / 2, ...column.map((node) => node.y + NODE.height + NODE.gapY / 2)];
    const y = gaps.reduce((best, gap) => (Math.abs(gap - direct) < Math.abs(best - direct) ? gap : best));
    curveTo(left, y);
    path += `H${left + NODE.width}`;
    at = { x: left + NODE.width, y };
  }
  curveTo(end.x, end.y);
  return path;
}

/** Call graph observed in traces. Services with no observed calls still appear as isolated nodes. */
export function ServiceGraph({ topology, selected, onSelect }: ServiceGraphProps) {
  const layout = useMemo(() => {
    const ranks = topologyRanks(topology);
    const columns: string[][] = [];
    for (const node of topology.nodes) {
      const rank = ranks.get(node.service) ?? 0;
      (columns[rank] ??= []).push(node.service);
    }
    const filled = columns.filter(Boolean);
    const tallest = Math.max(1, ...filled.map((column) => column.length));
    const height = tallest * (NODE.height + NODE.gapY) - NODE.gapY + NODE.pad * 2;
    const positions = new Map<string, { x: number; y: number }>();
    filled.forEach((column, c) => {
      const columnHeight = column.length * (NODE.height + NODE.gapY) - NODE.gapY;
      column.forEach((service, r) => {
        positions.set(service, {
          x: NODE.pad + c * (NODE.width + NODE.gapX),
          y: (height - columnHeight) / 2 + r * (NODE.height + NODE.gapY),
        });
      });
    });
    const nodes = filled.map((column) => column.map((service) => positions.get(service)!));
    return { positions, nodes, height, width: filled.length * (NODE.width + NODE.gapX) - NODE.gapX + NODE.pad * 2 };
  }, [topology]);

  const busiest = Math.max(1, ...topology.edges.map((edge) => edge.calls));
  const touches = (edge: { from: string; to: string }) => !selected || edge.from === selected || edge.to === selected;

  return (
    <div>
      <div className="thin-scroll overflow-x-auto" tabIndex={0} role="region" aria-label="Service dependency graph">
        <div className="relative mx-auto" style={{ width: layout.width, height: layout.height }}>
          <svg width={layout.width} height={layout.height} className="absolute inset-0" aria-hidden="true">
            <defs>
              {["ok", "bad"].map((kind) => (
                <marker key={kind} id={`arrow-${kind}`} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" markerUnits="userSpaceOnUse" orient="auto">
                  <path d="M0 0L8 4L0 8Z" fill={kind === "bad" ? "var(--chart-critical)" : "rgb(var(--ink-3))"} />
                </marker>
              ))}
            </defs>
            {topology.edges.map((edge) => {
              const a = layout.positions.get(edge.from);
              const b = layout.positions.get(edge.to);
              if (!a || !b) return null;
              const failing = edge.failures > 0;
              return (
                <path
                  key={`${edge.from}-${edge.to}`}
                  d={edgePath(a, b, layout.nodes)}
                  fill="none"
                  stroke={failing ? "var(--chart-critical)" : "rgb(var(--ink-3))"}
                  strokeWidth={1.25 + (edge.calls / busiest) * 2}
                  opacity={touches(edge) ? 0.9 : 0.2}
                  markerEnd={`url(#arrow-${failing ? "bad" : "ok"})`}
                />
              );
            })}
          </svg>
          {topology.nodes.map((node) => {
            const position = layout.positions.get(node.service)!;
            const related =
              !selected || node.service === selected || topology.edges.some((e) => (e.from === selected && e.to === node.service) || (e.to === selected && e.from === node.service));
            return (
              <button
                key={node.service}
                type="button"
                aria-pressed={onSelect ? node.service === selected : undefined}
                onClick={() => onSelect?.(node.service)}
                style={{ left: position.x, top: position.y, width: NODE.width, height: NODE.height }}
                className={cx(
                  "absolute rounded border bg-surface px-2.5 py-1.5 text-left transition-opacity",
                  node.service === selected ? "border-accent ring-1 ring-accent" : node.origins > 0 ? "border-critical" : "border-line-strong hover:border-ink-3",
                  !related && "opacity-40"
                )}
              >
                <span className="block truncate text-sm font-medium text-ink">{node.service}</span>
                <span className="num flex justify-between gap-2 text-2xs text-ink-3">
                  <span>{formatNumber(node.requests)} req</span>
                  <span className={node.failures > 0 ? "text-critical" : undefined}>{formatPercent(node.failures / node.requests, 0)} failed</span>
                </span>
                <span className="block truncate text-2xs text-critical">{node.origins > 0 ? `Origin of ${node.origins} failure${node.origins === 1 ? "" : "s"}` : "\u00a0"}</span>
              </button>
            );
          })}
        </div>
      </div>
      <details className="mt-3 text-sm">
        <summary className="w-fit rounded text-xs font-medium text-ink-2 hover:text-ink">View as table</summary>
        <div className="mt-2 grid gap-4 lg:grid-cols-2">
          <Table label="Calls between services">
            <thead>
              <tr>
                <Th>Caller</Th>
                <Th>Callee</Th>
                <Th align="right">Calls</Th>
                <Th align="right">Failed</Th>
              </tr>
            </thead>
            <tbody>
              {topology.edges.map((edge) => (
                <tr key={`${edge.from}-${edge.to}`}>
                  <Td>{edge.from}</Td>
                  <Td>{edge.to}</Td>
                  <Td align="right">{formatNumber(edge.calls)}</Td>
                  <Td align="right">{formatNumber(edge.failures)}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
          <Table label="Services in sampled traces">
            <thead>
              <tr>
                <Th>Service</Th>
                <Th align="right">Requests</Th>
                <Th align="right">Failed</Th>
                <Th align="right">Origins</Th>
                <Th align="right">Slowest</Th>
              </tr>
            </thead>
            <tbody>
              {topology.nodes.map((node) => (
                <tr key={node.service}>
                  <Td>{node.service}</Td>
                  <Td align="right">{formatNumber(node.requests)}</Td>
                  <Td align="right">{formatNumber(node.failures)}</Td>
                  <Td align="right">{formatNumber(node.origins)}</Td>
                  <Td align="right">{formatDuration(node.maxMs)}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        </div>
      </details>
    </div>
  );
}
