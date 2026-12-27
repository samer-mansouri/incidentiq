/**
 * One row per handled request, for `WITH ${REQUESTS_CTE} SELECT ... FROM requests`.
 * Parameters: $1 project, $2 from, $3 to.
 *
 * Services emit several log events per span, so a request is identified by its span and carries the highest
 * status it logged. Applications that report only through OpenTelemetry spans log no status code; their
 * requests come from server spans. A service never counts through both, and health probes and simulator
 * control calls are not user-facing traffic.
 */
export const REQUESTS_CTE = `
  logged_requests AS (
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
  ),
  requests AS (
    SELECT service_slug, t, status, duration_ms FROM logged_requests
    UNION ALL
    SELECT service_slug, start_time, COALESCE(http_status, CASE WHEN status = 'error' THEN 500 ELSE 200 END), duration_ms::float8
    FROM platform.trace_spans
    WHERE project_id = $1 AND start_time >= $2::timestamptz AND start_time < $3::timestamptz
      AND kind IN ('server', 'consumer') AND operation !~ ' /(internal|health|ready)'
      AND service_slug NOT IN (SELECT service_slug FROM logged_requests)
  )`;
