"use client";

import React from "react";
import { ArrowDown, ArrowUp } from "lucide-react";
import { cx } from "@/components/ui/cx";

export function Table({ label, children, className }: { label: string; children: React.ReactNode; className?: string }) {
  return (
    <div className="thin-scroll relative overflow-x-auto" role="region" aria-label={label} tabIndex={0}>
      <table className={cx("w-full border-collapse text-left text-sm", className)}>{children}</table>
    </div>
  );
}

export interface SortState<K extends string> {
  key: K;
  direction: "asc" | "desc";
}

export interface ThProps<K extends string> {
  children?: React.ReactNode;
  className?: string;
  align?: "left" | "right";
  sortKey?: K;
  sort?: SortState<K> | null;
  onSort?: (next: SortState<K>) => void;
}

export function Th<K extends string>({ children, className, align = "left", sortKey, sort, onSort }: ThProps<K>) {
  const active = sortKey !== undefined && sort?.key === sortKey;
  const Arrow = sort?.direction === "asc" ? ArrowUp : ArrowDown;
  return (
    <th
      scope="col"
      aria-sort={active ? (sort!.direction === "asc" ? "ascending" : "descending") : undefined}
      className={cx("whitespace-nowrap border-b border-line px-3 py-2 text-xs font-medium text-ink-3", align === "right" && "text-right", className)}
    >
      {sortKey && onSort ? (
        <button
          type="button"
          onClick={() => onSort({ key: sortKey, direction: active && sort!.direction === "desc" ? "asc" : "desc" })}
          className={cx("inline-flex items-center gap-1 rounded hover:text-ink", active && "text-ink")}
        >
          {children}
          <Arrow className={cx("h-3 w-3", !active && "opacity-0")} aria-hidden="true" />
        </button>
      ) : (
        children
      )}
    </th>
  );
}

export function Td({ children, className, align = "left", ...rest }: React.TdHTMLAttributes<HTMLTableCellElement> & { align?: "left" | "right" }) {
  return (
    <td className={cx("border-b border-line px-3 py-2 align-top text-ink-2", align === "right" && "num text-right", className)} {...rest}>
      {children}
    </td>
  );
}
