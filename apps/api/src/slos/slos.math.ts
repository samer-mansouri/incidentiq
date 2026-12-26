export type SloIndicator = 'availability' | 'latency';
export type SloAlertLevel = 'none' | 'slow_burn' | 'fast_burn' | 'no_data';

export interface BurnRates {
  '1h': number | null;
  '6h': number | null;
  '24h': number | null;
}

/**
 * One row per handled request, matching the request definition used by
 * insights.service.ts: grouped by service and span carrying the highest status,
 * excluding internal and health probe routes.
 */
export const REQUESTS_CTE = `
  requests AS (
    SELECT service_slug,
           min(event_time) AS t,
           max(CASE WHEN COALESCE(attributes->>'status_code', attributes->>'http.status_code') ~ '^[0-9]{3}$'
                    THEN COALESCE(attributes->>'status_code', attributes->>'http.status_code')::int END) AS status,
           max(CASE WHEN attributes->>'duration_ms' ~ '^[0-9]+([.][0-9]+)?$'
                    THEN (attributes->>'duration_ms')::float8 END) AS duration_ms
    FROM platform.telemetry_events
    WHERE project_id = $1 AND event_time >= $2::timestamptz AND event_time < $3::timestamptz
    GROUP BY service_slug, COALESCE(span_id, event_id)
    HAVING bool_or(attributes ? 'status_code' OR attributes ? 'http.status_code')
       AND NOT COALESCE(bool_or(attributes->>'path' LIKE '/internal/%' OR attributes->>'path' LIKE '/health%'), false)
  )`;

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

export function computeSli(good: number, total: number): number | null {
  if (!Number.isFinite(total) || total <= 0) {
    return null;
  }
  return roundTo(good / total, 6);
}

export function computeBurnRate(
  sli: number | null,
  objective: number,
): number | null {
  if (sli === null) {
    return null;
  }
  const errorBudget = 1 - objective;
  if (errorBudget <= 0) {
    return null;
  }
  return roundTo((1 - sli) / errorBudget, 4);
}

export function computeErrorBudgetRemaining(
  sli: number | null,
  objective: number,
): number | null {
  if (sli === null) {
    return null;
  }
  const errorBudget = 1 - objective;
  if (errorBudget <= 0) {
    return null;
  }
  return roundTo((sli - objective) / errorBudget, 6);
}

export function classifySloAlert(
  total: number,
  burnRate: BurnRates,
): SloAlertLevel {
  if (
    total <= 0 ||
    (burnRate['1h'] === null &&
      burnRate['6h'] === null &&
      burnRate['24h'] === null)
  ) {
    return 'no_data';
  }
  if (
    burnRate['1h'] !== null &&
    burnRate['1h'] >= 14.4 &&
    burnRate['6h'] !== null &&
    burnRate['6h'] >= 6
  ) {
    return 'fast_burn';
  }
  if (
    (burnRate['6h'] !== null && burnRate['6h'] >= 6) ||
    (burnRate['24h'] !== null && burnRate['24h'] >= 3)
  ) {
    return 'slow_burn';
  }
  return 'none';
}
