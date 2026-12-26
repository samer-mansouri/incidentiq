import {
  asString,
  buildEvent,
  isRecord,
  nowIso,
  resolveService,
  stableEventKey,
  toIso,
} from '../redact.js';
import type { AdapterContext, InfraEvent, Severity } from '../types.js';

function mapAlertSeverity(status: string, labelSeverity: string | null): Severity {
  if (status === 'resolved') {
    return 'info';
  }
  switch ((labelSeverity ?? '').toLowerCase()) {
    case 'critical':
    case 'page':
      return 'critical';
    case 'error':
    case 'high':
      return 'error';
    case 'warning':
    case 'warn':
      return 'warning';
    default:
      return 'warning';
  }
}

export function normalizePrometheus(raw: unknown, ctx: AdapterContext): InfraEvent[] {
  if (!isRecord(raw)) {
    return [];
  }
  const alerts = Array.isArray(raw.alerts) ? raw.alerts : [];
  if (alerts.length === 0) {
    return [];
  }
  const observed = nowIso(ctx);
  const groupStatus = (asString(raw.status) ?? 'firing').toLowerCase();
  const events: InfraEvent[] = [];

  for (const alert of alerts) {
    if (!isRecord(alert)) {
      continue;
    }
    const labels = isRecord(alert.labels) ? alert.labels : {};
    const annotations = isRecord(alert.annotations) ? alert.annotations : {};
    const alertName = asString(labels.alertname) ?? 'Alert';
    const status = (asString(alert.status) ?? groupStatus).toLowerCase() === 'resolved' ? 'resolved' : 'firing';
    const fingerprint = asString(alert.fingerprint) ?? alertName;
    const namespace = asString(labels.namespace) ?? ctx.namespace ?? null;
    const cluster = asString(labels.cluster) ?? ctx.cluster ?? null;
    const host = asString(labels.instance) ?? asString(labels.node) ?? ctx.host ?? null;
    const service = resolveService(
      ctx,
      asString(labels.service),
      asString(labels.job),
      asString(labels.app),
      alertName,
    );
    const summary =
      asString(annotations.summary) ??
      asString(annotations.description) ??
      `${alertName} is ${status}`;
    const eventTime = toIso(status === 'resolved' ? alert.endsAt : alert.startsAt, observed);
    const severity = mapAlertSeverity(status, asString(labels.severity));

    events.push(
      buildEvent(
        {
          event_key: stableEventKey(['prometheus', fingerprint, status]),
          source_type: 'prometheus',
          cluster,
          namespace,
          service,
          host,
          resource_kind: 'Alert',
          resource_name: alertName,
          event_time: eventTime,
          observed_time: observed,
          severity,
          category: 'alert',
          operation: status,
          message: `[${status}] ${alertName}: ${summary}`,
          attributes: {
            alertname: alertName,
            alert_status: status,
            fingerprint,
            ...(asString(labels.severity) ? { label_severity: asString(labels.severity) } : {}),
            ...(asString(annotations.runbook_url) ? { runbook_url: asString(annotations.runbook_url) } : {}),
          },
        },
        ctx,
      ),
    );
  }

  return events;
}
