const DASH = "—";

function valid(value: string | null | undefined): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

const pad = (n: number, width = 2) => String(n).padStart(width, "0");

export function formatDateTime(value?: string | null): string {
  const d = valid(value);
  if (!d) return DASH;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function formatClock(value?: string | null, withMs = false): string {
  const d = valid(value);
  if (!d) return DASH;
  const base = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  return withMs ? `${base}.${pad(d.getMilliseconds(), 3)}` : base;
}

export function formatRelative(value?: string | null, now = Date.now()): string {
  const d = valid(value);
  if (!d) return DASH;
  const seconds = Math.round((now - d.getTime()) / 1000);
  const abs = Math.abs(seconds);
  const [amount, unit] =
    abs < 60 ? [abs, "s"] : abs < 3600 ? [Math.floor(abs / 60), "m"] : abs < 86400 ? [Math.floor(abs / 3600), "h"] : [Math.floor(abs / 86400), "d"];
  if (abs < 5) return "now";
  return seconds >= 0 ? `${amount}${unit} ago` : `in ${amount}${unit}`;
}

export function formatDuration(ms?: number | null): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return DASH;
  if (ms > 0 && ms < 1) return "<1 ms";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;
  const totalSeconds = Math.round(ms / 1000);
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m ${s}s`;
}

export function formatBetween(start?: string | null, end?: string | null): string {
  const a = valid(start);
  const b = valid(end);
  return a && b ? formatDuration(b.getTime() - a.getTime()) : DASH;
}

export function formatNumber(value?: number | null): string {
  return value === null || value === undefined ? DASH : value.toLocaleString("en-US");
}

export function formatCompact(value?: number | null): string {
  if (value === null || value === undefined) return DASH;
  return new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(value);
}

export function formatPercent(ratio?: number | null, digits = 1): string {
  return ratio === null || ratio === undefined || !Number.isFinite(ratio) ? DASH : `${(ratio * 100).toFixed(digits)}%`;
}

export function formatUsd(value?: number | null): string {
  if (value === null || value === undefined) return DASH;
  if (value === 0) return "$0";
  return `$${value.toFixed(value < 0.1 ? 4 : 2)}`;
}

export function shortId(value?: string | null, length = 8): string {
  if (!value) return DASH;
  return value.length > length ? value.slice(0, length) : value;
}

/** `dependency_outage` → `Dependency outage` */
export function humanize(value?: string | null): string {
  if (!value) return DASH;
  const text = value.replace(/[_-]+/g, " ").trim().toLowerCase();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function formatBytes(bytes?: number | null): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return DASH;
  if (bytes === 0) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  const idx = Math.min(units.length - 1, Math.floor(Math.log(Math.abs(bytes)) / Math.log(1024)));
  const scaled = bytes / 1024 ** idx;
  return `${scaled >= 100 || idx === 0 ? scaled.toFixed(0) : scaled.toFixed(1)} ${units[idx]}`;
}

/** Neutral timing relative to an incident start — never implies causation. */
export function formatChangeTiming(changedAt: string, referenceAt: string): string {
  const changed = valid(changedAt);
  const reference = valid(referenceAt);
  if (!changed || !reference) return DASH;
  const diffSeconds = Math.round((reference.getTime() - changed.getTime()) / 1000);
  const abs = Math.abs(diffSeconds);
  if (abs < 30) return "changed at incident start";
  const amount =
    abs < 3600
      ? `${Math.max(1, Math.round(abs / 60))} min`
      : abs < 86_400
        ? `${Math.round(abs / 3600)} h`
        : `${Math.round(abs / 86_400)} d`;
  return diffSeconds > 0 ? `changed ${amount} before` : `changed ${amount} after`;
}
