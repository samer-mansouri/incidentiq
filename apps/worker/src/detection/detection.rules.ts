import * as crypto from 'node:crypto';
import type {
  DetectorWindowRecord,
  IncidentSeverity,
  TelemetryEventRecord,
  WindowResult,
} from './detection.types';

export const WINDOW_DURATION_MS = 30_000;
export const LATE_EVENT_GRACE_MS = 10_000;

export const ERROR_RATE_RULE_ID = 'error_rate_5xx';
export const ERROR_RATE_RULE_VERSION = '1.0.0';
export const ERROR_RATE_THRESHOLD = 0.1;
export const MIN_REQUEST_VOLUME = 20;
export const ERROR_RATE_CONSECUTIVE_WINDOWS = 2;

export const DEPENDENCY_RULE_ID = 'dependency_unavailable';
export const DEPENDENCY_RULE_VERSION = '1.0.0';
export const DEPENDENCY_FAILURE_THRESHOLD = 5;

export const LATENCY_RULE_ID = 'latency_degradation';
export const LATENCY_RULE_VERSION = '1.2.0';
export const LATENCY_P95_THRESHOLD_MS = 1000;
/** A service that normally answers in 20 ms is in trouble long before one second. */
export const LATENCY_BASELINE_FACTOR = 5;
export const LATENCY_RELATIVE_FLOOR_MS = 200;
export const LATENCY_BASELINE_FULL_WINDOWS = 3;
export const LATENCY_CONSECUTIVE_WINDOWS = 2;

export const INFRASTRUCTURE_RULE_ID = 'infrastructure_failure';
export const INFRASTRUCTURE_RULE_VERSION = '1.0.0';

export const SILENCE_RULE_ID = 'telemetry_silence';
export const SILENCE_RULE_VERSION = '1.0.0';

export const RECOVERY_ERROR_RATIO_THRESHOLD = 0.03;
export const RECOVERY_CONSECUTIVE_WINDOWS = 3;

export interface WindowBounds {
  windowStartMs: number;
  windowEndMs: number;
  windowStartIso: string;
  windowEndIso: string;
}

export function getWindowBounds(
  timestamp: string | number | Date,
  windowDurationMs = WINDOW_DURATION_MS,
): WindowBounds {
  const epochMs =
    typeof timestamp === 'number'
      ? timestamp
      : timestamp instanceof Date
        ? timestamp.getTime()
        : Date.parse(timestamp);

  if (!Number.isFinite(epochMs)) {
    throw new Error(`Invalid timestamp for window calculation: ${String(timestamp)}`);
  }

  const windowStartMs = Math.floor(epochMs / windowDurationMs) * windowDurationMs;
  const windowEndMs = windowStartMs + windowDurationMs;
  return {
    windowStartMs,
    windowEndMs,
    windowStartIso: new Date(windowStartMs).toISOString(),
    windowEndIso: new Date(windowEndMs).toISOString(),
  };
}

export function isWindowFinalized(
  windowEndIso: string,
  nowMs: number,
  graceMs = LATE_EVENT_GRACE_MS,
): boolean {
  const windowEndMs = Date.parse(windowEndIso);
  if (!Number.isFinite(windowEndMs)) {
    return false;
  }
  return nowMs >= windowEndMs + graceMs;
}

export interface FingerprintInput {
  projectId: string;
  environment: string;
  target: string;
  signature: string;
  ruleId: string;
}

export function computeIncidentFingerprint(input: FingerprintInput): string {
  const canonical = [
    input.projectId.trim(),
    input.environment.trim(),
    input.target.trim(),
    input.signature.trim(),
    input.ruleId.trim(),
  ].join('|');
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

export function extractStatusCode(
  attributes: Record<string, string | number | boolean | null>,
): number | null {
  const raw =
    attributes.status_code ??
    attributes.http_status ??
    attributes['http.status_code'] ??
    attributes.status;

  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw;
  }
  if (typeof raw === 'string' && /^\d{3}$/.test(raw.trim())) {
    return Number(raw.trim());
  }
  return null;
}

export function extractLatencyMs(
  attributes: Record<string, string | number | boolean | null>,
): number | null {
  const raw = attributes.latency_ms ?? attributes.duration_ms;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return raw;
  }
  return null;
}

export function computeP95(values: number[]): number | null {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil(0.95 * sorted.length) - 1);
  return sorted[index] ?? null;
}

export function extractDependencyName(
  attributes: Record<string, string | number | boolean | null>,
): string | null {
  const raw =
    attributes.dependency ??
    attributes.target_service ??
    attributes.upstream ??
    attributes.peer_service;
  if (typeof raw === 'string' && raw.trim().length > 0) {
    return raw.trim();
  }
  // Cache clients often log only the lookup result, because a fallback still answered the request.
  return isCacheFailure(attributes) ? 'cache' : null;
}

function isCacheFailure(attributes: Record<string, string | number | boolean | null>): boolean {
  return attributes.cache_status === 'unavailable' || attributes.cache_status === 'error';
}

export function isDependencyFailureEvent(event: TelemetryEventRecord): boolean {
  const dep = extractDependencyName(event.attributes);
  if (!dep) {
    return false;
  }
  const statusCode = extractStatusCode(event.attributes);
  if (statusCode !== null && statusCode >= 500) {
    return true;
  }
  if (
    event.attributes.dependency_status === 'unavailable' ||
    event.attributes.error === true ||
    isCacheFailure(event.attributes) ||
    typeof event.attributes.error_code === 'string'
  ) {
    return true;
  }
  return event.severity === 'ERROR' || event.severity === 'FATAL';
}

export function isCompletedRequestEvent(event: TelemetryEventRecord): boolean {
  if (extractStatusCode(event.attributes) !== null) {
    return true;
  }
  return event.attributes.request_completed === true;
}

export function is5xxErrorEvent(event: TelemetryEventRecord): boolean {
  const statusCode = extractStatusCode(event.attributes);
  if (statusCode !== null) {
    return statusCode >= 500 && statusCode <= 599;
  }
  return event.attributes.is_5xx === true;
}

export function evaluateErrorRateWindow(params: {
  projectId: string;
  environment: string;
  serviceSlug: string;
  windowStartIso: string;
  windowEndIso: string;
  events: TelemetryEventRecord[];
  previousWindow: DetectorWindowRecord | null;
}): DetectorWindowRecord {
  // One request can log several lines with a status, for example its cause and then its completion.
  const requests = new Map<string, { failed: boolean; latencyMs: number | null }>();
  for (const event of params.events.filter(isCompletedRequestEvent)) {
    const key = event.span_id ?? event.event_id;
    const known = requests.get(key);
    const latencyMs = extractLatencyMs(event.attributes);
    requests.set(key, {
      failed: is5xxErrorEvent(event) || (known?.failed ?? false),
      latencyMs: latencyMs === null ? (known?.latencyMs ?? null) : Math.max(latencyMs, known?.latencyMs ?? 0),
    });
  }
  const requestCount = requests.size;
  const errorCount = [...requests.values()].filter((r) => r.failed).length;
  const latencies = [...requests.values()].map((r) => r.latencyMs).filter((v): v is number => v !== null);

  const errorRatio = requestCount > 0 ? Number((errorCount / requestCount).toFixed(6)) : null;
  const p95LatencyMs = computeP95(latencies);

  let result: WindowResult = 'healthy';
  if (requestCount < MIN_REQUEST_VOLUME) {
    result = 'insufficient_sample';
  } else if (errorRatio !== null && errorRatio >= ERROR_RATE_THRESHOLD) {
    const prevQualified =
      params.previousWindow !== null &&
      params.previousWindow.metrics.request_count >= MIN_REQUEST_VOLUME &&
      (params.previousWindow.metrics.error_ratio ?? 0) >= ERROR_RATE_THRESHOLD;

    result = prevQualified ? 'breached' : 'healthy';
  }

  return {
    project_id: params.projectId,
    rule_id: ERROR_RATE_RULE_ID,
    rule_version: ERROR_RATE_RULE_VERSION,
    scope_key: `${params.environment}:${params.serviceSlug}`,
    window_start: params.windowStartIso,
    window_end: params.windowEndIso,
    metrics: {
      request_count: requestCount,
      error_count: errorCount,
      error_ratio: errorRatio,
      p95_latency_ms: p95LatencyMs,
    },
    result,
  };
}

export function evaluateDependencyWindow(params: {
  projectId: string;
  environment: string;
  serviceSlug: string;
  dependency: string;
  windowStartIso: string;
  windowEndIso: string;
  events: TelemetryEventRecord[];
}): DetectorWindowRecord {
  const dedupKeys = new Set<string>();
  for (const event of params.events) {
    if (extractDependencyName(event.attributes) === params.dependency && isDependencyFailureEvent(event)) {
      const key = event.request_id ?? event.trace_id ?? event.event_id;
      dedupKeys.add(key);
    }
  }

  const dependencyFailures = dedupKeys.size;
  const result: WindowResult =
    dependencyFailures >= DEPENDENCY_FAILURE_THRESHOLD ? 'breached' : 'healthy';

  return {
    project_id: params.projectId,
    rule_id: DEPENDENCY_RULE_ID,
    rule_version: DEPENDENCY_RULE_VERSION,
    scope_key: `${params.environment}:${params.serviceSlug}:${params.dependency}`,
    window_start: params.windowStartIso,
    window_end: params.windowEndIso,
    metrics: {
      request_count: params.events.length,
      error_count: dependencyFailures,
      error_ratio: params.events.length > 0 ? Number((dependencyFailures / params.events.length).toFixed(6)) : null,
      p95_latency_ms: null,
      dependency_failures: dependencyFailures,
    },
    result,
  };
}

/**
 * The fixed limit, or a lower one when earlier healthy windows show what is normal for this service. A short history
 * proves less, so it demands a larger jump instead of being ignored: 15 times after one window, 5 times after three.
 */
export function latencyThreshold(healthyWindows: DetectorWindowRecord[]): number {
  const values = healthyWindows
    .filter((w) => w.result === 'healthy' && w.metrics.request_count >= MIN_REQUEST_VOLUME)
    .map((w) => w.metrics.p95_latency_ms)
    .filter((v): v is number => v !== null)
    .sort((a, b) => a - b);
  if (!values.length) return LATENCY_P95_THRESHOLD_MS;
  const median = values[Math.floor(values.length / 2)]!;
  const factor = LATENCY_BASELINE_FACTOR * Math.max(1, LATENCY_BASELINE_FULL_WINDOWS / values.length);
  return Math.min(LATENCY_P95_THRESHOLD_MS, Math.max(LATENCY_RELATIVE_FLOOR_MS, median * factor));
}

export function evaluateLatencyWindow(params: {
  projectId: string;
  environment: string;
  serviceSlug: string;
  windowStartIso: string;
  windowEndIso: string;
  events: TelemetryEventRecord[];
  previousWindow: DetectorWindowRecord | null;
  thresholdMs?: number;
}): DetectorWindowRecord {
  const threshold = params.thresholdMs ?? LATENCY_P95_THRESHOLD_MS;
  const requestEvents = params.events.filter(isCompletedRequestEvent);
  const requestCount = requestEvents.length;
  const errorCount = requestEvents.filter(is5xxErrorEvent).length;
  const latencies = requestEvents
    .map((e) => extractLatencyMs(e.attributes))
    .filter((v): v is number => v !== null);

  const errorRatio = requestCount > 0 ? Number((errorCount / requestCount).toFixed(6)) : null;
  const p95LatencyMs = computeP95(latencies);

  let result: WindowResult = 'healthy';
  if (requestCount < MIN_REQUEST_VOLUME) {
    result = 'insufficient_sample';
  } else if (p95LatencyMs !== null && p95LatencyMs >= threshold) {
    const prevQualified =
      params.previousWindow !== null &&
      params.previousWindow.metrics.request_count >= MIN_REQUEST_VOLUME &&
      (params.previousWindow.metrics.p95_latency_ms ?? 0) >= threshold;

    result = prevQualified ? 'breached' : 'healthy';
  }

  return {
    project_id: params.projectId,
    rule_id: LATENCY_RULE_ID,
    rule_version: LATENCY_RULE_VERSION,
    scope_key: `${params.environment}:${params.serviceSlug}`,
    window_start: params.windowStartIso,
    window_end: params.windowEndIso,
    metrics: {
      request_count: requestCount,
      error_count: errorCount,
      error_ratio: errorRatio,
      p95_latency_ms: p95LatencyMs,
    },
    result,
  };
}

export function isRecoveryObserved(consecutiveWindowsNewestFirst: DetectorWindowRecord[]): boolean {
  if (consecutiveWindowsNewestFirst.length < RECOVERY_CONSECUTIVE_WINDOWS) {
    return false;
  }

  const slice = consecutiveWindowsNewestFirst.slice(0, RECOVERY_CONSECUTIVE_WINDOWS);
  for (let i = 0; i < slice.length; i += 1) {
    const win = slice[i]!;
    if (
      win.result !== 'healthy' ||
      win.metrics.request_count < MIN_REQUEST_VOLUME ||
      win.metrics.error_ratio === null ||
      win.metrics.error_ratio >= RECOVERY_ERROR_RATIO_THRESHOLD
    ) {
      return false;
    }
    if (i > 0) {
      const newerStart = Date.parse(slice[i - 1]!.window_start);
      const olderStart = Date.parse(win.window_start);
      if (newerStart - olderStart !== WINDOW_DURATION_MS) {
        return false;
      }
    }
  }

  return true;
}

export function deriveAlertSeverity(window: DetectorWindowRecord): IncidentSeverity {
  if (window.rule_id === INFRASTRUCTURE_RULE_ID) return 'high';
  if (window.rule_id === DEPENDENCY_RULE_ID) {
    const failures = window.metrics.dependency_failures ?? window.metrics.error_count;
    return failures >= 15 ? 'critical' : 'high';
  }
  if (window.rule_id === LATENCY_RULE_ID) {
    const p95 = window.metrics.p95_latency_ms ?? 0;
    return p95 >= 3000 ? 'critical' : 'high';
  }
  const ratio = window.metrics.error_ratio ?? 0;
  return ratio >= 0.5 ? 'critical' : 'high';
}
