import React from "react";

export interface BarRow {
  key: string;
  label: React.ReactNode;
  /** Null renders as “not measured” rather than an empty bar. */
  value: number | null;
  color?: string;
  note?: string;
}

export interface BarListProps {
  rows: BarRow[];
  max: number;
  format: (value: number) => string;
  labelWidth?: string;
}

/** Horizontal bars with the value printed beside each one, so no tooltip or table is needed. */
export function BarList({ rows, max, format, labelWidth = "9rem" }: BarListProps) {
  return (
    <ul className="space-y-2">
      {rows.map((row) => (
        <li
          key={row.key}
          title={row.note}
          className="grid items-center gap-3 text-xs"
          style={{ gridTemplateColumns: `minmax(0, ${labelWidth}) minmax(3rem, 1fr) auto` }}
        >
          <span className="truncate text-ink-2">{row.label}</span>
          <span className="h-3 border-l border-line-strong">
            {row.value !== null && (
              <span
                className="block h-full rounded-r"
                style={{
                  width: `${Math.max(row.value > 0 ? 0.75 : 0, Math.min(100, (row.value / Math.max(max, 1e-9)) * 100))}%`,
                  background: row.color ?? "var(--chart-1)",
                }}
              />
            )}
          </span>
          <span className="num min-w-14 text-right font-medium text-ink">
            {row.value === null ? <span className="font-normal text-ink-3">not measured</span> : format(row.value)}
          </span>
        </li>
      ))}
    </ul>
  );
}
