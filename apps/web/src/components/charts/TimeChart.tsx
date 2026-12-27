"use client";

import React, { useEffect, useId, useRef, useState } from "react";
import { columnPath, linePaths, niceMax } from "@/components/charts/scale";

export interface TimeSeries {
  key: string;
  label: string;
  color: string;
  values: Array<number | null>;
}

export interface TimeChartProps {
  title: string;
  /** For cards that already print the title; it stays available to screen readers. */
  hideTitle?: boolean;
  times: string[];
  series: TimeSeries[];
  format: (value: number | null) => string;
  /** Lines for rates and latencies; stacked columns for counts. */
  kind?: "line" | "columns";
  height?: number;
  emptyLabel?: string;
}

const EDGE = { top: 8, right: 8, bottom: 20, left: 44 };

function useWidth(): [React.RefObject<HTMLDivElement | null>, number] {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(600);
  useEffect(() => {
    const node = ref.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.max(240, Math.round(entry!.contentRect.width))));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return [ref, width];
}

function axisLabel(iso: string, spanMs: number): string {
  const d = new Date(iso);
  const two = (n: number) => String(n).padStart(2, "0");
  if (spanMs < 5 * 60_000) return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
  return spanMs > 2 * 86_400_000 ? `${two(d.getMonth() + 1)}-${two(d.getDate())}` : `${two(d.getHours())}:${two(d.getMinutes())}`;
}

export function TimeChart({ title, hideTitle = false, times, series, format, kind = "line", height = 168, emptyLabel = "No data in this range" }: TimeChartProps) {
  const [ref, width] = useWidth();
  const [active, setActive] = useState<number | null>(null);
  const captionId = useId();

  const count = times.length;
  const totals = times.map((_, i) => series.reduce((sum, s) => sum + (s.values[i] ?? 0), 0));
  const peak = kind === "columns" ? Math.max(0, ...totals) : Math.max(0, ...series.flatMap((s) => s.values.map((v) => v ?? 0)));
  const max = niceMax(peak);
  // Room for the longest axis label at 10px, so units such as "0.400 cores" are not cut off.
  const longest = Math.max(...[0, 0.5, 1].map((fraction) => format(max * fraction).length));
  const MARGIN = { ...EDGE, left: Math.max(EDGE.left, longest * 6 + 10) };
  const plotW = width - MARGIN.left - MARGIN.right;
  const plotH = height - MARGIN.top - MARGIN.bottom;
  const slot = plotW / Math.max(1, count);
  const x = (index: number) => MARGIN.left + slot * (index + 0.5);

  const y = (value: number) => MARGIN.top + plotH - (value / max) * plotH;
  const hasData = series.some((s) => s.values.some((v) => v !== null && (kind === "line" || v > 0)));

  const spanMs = count > 1 ? new Date(times[count - 1]!).getTime() - new Date(times[0]!).getTime() : 0;
  const tickCount = Math.min(count, width < 420 ? 3 : 5);
  const ticks = Array.from({ length: tickCount }, (_, i) => Math.round((i * (count - 1)) / Math.max(1, tickCount - 1)));
  const barWidth = Math.max(1, Math.min(24, slot - 2));

  const select = (index: number) => setActive(Math.max(0, Math.min(count - 1, index)));

  return (
    <figure ref={ref} className="min-w-0">
      <figcaption id={captionId} className="mb-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-ink-3">
        <span className={hideTitle ? "sr-only" : "font-medium text-ink-2"}>{title}</span>
        {series.length > 1 &&
          series.map((s) => (
            <span key={s.key} className="inline-flex items-center gap-1.5">
              <span aria-hidden="true" className="h-2 w-2 rounded-sm" style={{ background: s.color }} />
              {s.label}
            </span>
          ))}
      </figcaption>
      {!hasData ? (
        <div className="flex items-center justify-center rounded bg-sunken text-sm text-ink-3" style={{ height }}>
          {emptyLabel}
        </div>
      ) : (
        <div className="relative">
          <svg
            width={width}
            height={height}
            viewBox={`0 0 ${width} ${height}`}
            className="block max-w-full"
            role="img"
            aria-labelledby={captionId}
            tabIndex={0}
            onPointerMove={(e) => {
              const box = e.currentTarget.getBoundingClientRect();
              select(Math.floor((e.clientX - box.left - MARGIN.left) / slot));
            }}
            onPointerLeave={() => setActive(null)}
            onBlur={() => setActive(null)}
            onKeyDown={(e) => {
              if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
              e.preventDefault();
              select((active ?? (e.key === "ArrowRight" ? -1 : count)) + (e.key === "ArrowRight" ? 1 : -1));
            }}
          >
            {[0, 0.5, 1].map((fraction) => (
              <g key={fraction}>
                <line
                  x1={MARGIN.left}
                  x2={width - MARGIN.right}
                  y1={y(max * fraction)}
                  y2={y(max * fraction)}
                  className={fraction === 0 ? "stroke-line-strong" : "stroke-line"}
                />
                <text x={MARGIN.left - 6} y={y(max * fraction) + 3.5} textAnchor="end" className="num fill-ink-3 text-[10px]">
                  {format(max * fraction)}
                </text>
              </g>
            ))}
            {ticks.map((index, i) => (
              <text
                key={index}
                x={x(index)}
                y={height - 5}
                textAnchor={i === 0 ? "start" : i === ticks.length - 1 ? "end" : "middle"}
                className="num fill-ink-3 text-[10px]"
              >
                {axisLabel(times[index]!, spanMs)}
              </text>
            ))}
            {active !== null && (
              <line x1={x(active)} x2={x(active)} y1={MARGIN.top} y2={MARGIN.top + plotH} className="stroke-ink-3" strokeWidth={1} />
            )}
            {kind === "columns"
              ? times.map((time, i) => {
                  let base = 0;
                  const present = series.filter((s) => (s.values[i] ?? 0) > 0);
                  return present.map((s, order) => {
                    const value = s.values[i]!;
                    const top = y(base + value);
                    const h = y(base) - top;
                    base += value;
                    const isTop = order === present.length - 1;
                    const drawn = Math.max(1, isTop ? h : h - (h > 4 ? 2 : 0));
                    const left = x(i) - barWidth / 2;
                    const topEdge = isTop ? top : top + (h > 4 ? 2 : 0);
                    return (
                      <path
                        key={`${time}-${s.key}`}
                        d={isTop ? columnPath(left, top, barWidth, drawn) : `M${left} ${topEdge}h${barWidth}v${drawn}h${-barWidth}Z`}
                        fill={s.color}
                        opacity={active === null || active === i ? 1 : 0.55}
                      />
                    );
                  });
                })
              : series.map((s) => {
                  const points = s.values.map((v, i) => ({ x: x(i), y: v === null ? null : y(v) }));
                  return (
                    <g key={s.key}>
                      {linePaths(points).map((d) => (
                        <path key={d} d={d} fill="none" stroke={s.color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
                      ))}
                      {points.map((p, i) => {
                        const isolated = p.y !== null && (points[i - 1]?.y ?? null) === null && (points[i + 1]?.y ?? null) === null;
                        return p.y !== null && (isolated || active === i) ? (
                          <circle key={i} cx={p.x} cy={p.y} r={active === i ? 4 : 2.5} fill={s.color} className="stroke-surface" strokeWidth={active === i ? 2 : 0} />
                        ) : null;
                      })}
                    </g>
                  );
                })}
          </svg>
          {active !== null && (
            <div
              className="pointer-events-none absolute top-1 z-10 min-w-36 rounded border border-line bg-raised px-2.5 py-1.5 text-xs shadow-pop"
              style={x(active) > width / 2 ? { right: width - x(active) + 10 } : { left: x(active) + 10 }}
              role="status"
            >
              <p className="num mb-1 text-ink-3">{new Date(times[active]!).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", ...(spanMs < 5 * 60_000 ? { second: "2-digit" } : {}) })}</p>
              {series.map((s) => (
                <p key={s.key} className="flex items-center gap-2">
                  <span aria-hidden="true" className="h-2 w-2 rounded-sm" style={{ background: s.color }} />
                  <span className="text-ink-2">{s.label}</span>
                  <span className="num ml-auto pl-3 font-medium text-ink">{format(s.values[active] ?? null)}</span>
                </p>
              ))}
            </div>
          )}
        </div>
      )}
    </figure>
  );
}
