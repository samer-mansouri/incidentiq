import React, { useId } from "react";
import { cx } from "@/components/ui/cx";

export interface PanelProps {
  title?: React.ReactNode;
  description?: React.ReactNode;
  actions?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
  /** Removes body padding for tables and other edge-to-edge content. */
  flush?: boolean;
}

export function Panel({ title, description, actions, children, className, flush }: PanelProps) {
  const id = useId();
  return (
    <section
      aria-labelledby={title ? id : undefined}
      className={cx("min-w-0 rounded-md border border-line bg-surface", className)}
    >
      {title && (
        <header className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 border-b border-line px-4 py-2.5">
          <div className="min-w-0">
            <h2 id={id} className="text-base font-semibold text-ink">
              {title}
            </h2>
            {description && <p className="text-xs text-ink-3">{description}</p>}
          </div>
          {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
        </header>
      )}
      <div className={flush ? undefined : "p-4"}>{children}</div>
    </section>
  );
}

export interface FactsProps {
  items: Array<{ label: string; value: React.ReactNode; mono?: boolean }>;
  className?: string;
}

/** Label and value pairs for record metadata. */
export function Facts({ items, className }: FactsProps) {
  return (
    <dl className={cx("grid gap-x-6 gap-y-3", className ?? "grid-cols-2 sm:grid-cols-3")}>
      {items.map((item) => (
        <div key={item.label} className="min-w-0">
          <dt className="eyebrow">{item.label}</dt>
          <dd className={cx("num break-words text-sm text-ink", item.mono && "break-all font-mono text-xs leading-5")}>
            {item.value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

export interface NoticeProps {
  tone?: "neutral" | "warning" | "critical" | "ok" | "info";
  title?: string;
  children?: React.ReactNode;
  actions?: React.ReactNode;
  className?: string;
}

const NOTICE_TONES = {
  neutral: "border-line bg-sunken text-ink-2",
  warning: "border-warning/30 bg-warning-soft text-warning",
  critical: "border-critical/30 bg-critical-soft text-critical",
  ok: "border-ok/30 bg-ok-soft text-ok",
  info: "border-info/30 bg-info-soft text-info",
};

export function Notice({ tone = "neutral", title, children, actions, className }: NoticeProps) {
  return (
    <div className={cx("flex flex-wrap items-center justify-between gap-3 rounded border px-3 py-2 text-sm", NOTICE_TONES[tone], className)}>
      <div className="min-w-0 flex-1 basis-56">
        {title && <p className="font-medium">{title}</p>}
        {children && <div className={tone === "neutral" ? undefined : "text-ink-2"}>{children}</div>}
      </div>
      {actions && <div className="flex gap-2">{actions}</div>}
    </div>
  );
}
