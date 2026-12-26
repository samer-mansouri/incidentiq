import {
  asNumber,
  asString,
  buildEvent,
  isRecord,
  nowIso,
  parseJsonLines,
  resolveService,
  stableEventKey,
  toIso,
} from '../redact.js';
import type { AdapterContext, InfraEvent, Severity } from '../types.js';

const ALLOWLISTED_TYPES = new Set([
  'diagnostic',
  'apply_start',
  'apply_complete',
  'apply_errored',
  'change_summary',
  'planned_change',
]);

function mapDiagnosticSeverity(level: string | null): Severity {
  switch ((level ?? '').toLowerCase()) {
    case 'error':
      return 'error';
    case 'warning':
    case 'warn':
      return 'warning';
    default:
      return 'info';
  }
}

function normalizeTerraformLine(line: Record<string, unknown>, ctx: AdapterContext): InfraEvent[] {
  const type = (asString(line.type) ?? '').toLowerCase();
  if (!ALLOWLISTED_TYPES.has(type)) {
    return [];
  }

  const observed = nowIso(ctx);
  const eventTime = toIso(line['@timestamp'], observed);
  const runId = asString(line.run_id) ?? asString(line.execution_id);

  if (type === 'diagnostic') {
    const diag = isRecord(line.diagnostic) ? line.diagnostic : {};
    const severity = mapDiagnosticSeverity(asString(diag.severity));
    const summary = asString(diag.summary) ?? asString(line['@message']) ?? 'Terraform diagnostic';
    const detail = asString(diag.detail);
    const address = asString(diag.address);
    const message = detail ? `${summary}: ${detail}` : summary;
    const service = resolveService(ctx, address);

    return [
      buildEvent(
        {
          event_key: stableEventKey(['terraform', runId ?? '', 'diagnostic', address ?? '', summary]),
          source_type: 'terraform',
          service,
          resource_kind: 'terraform_diagnostic',
          resource_name: address,
          execution_id: runId,
          event_time: eventTime,
          observed_time: observed,
          severity,
          category: 'provisioning',
          operation: 'diagnostic',
          message,
          attributes: {
            terraform_level: asString(diag.severity) ?? 'info',
            ...(address ? { resource_address: address } : {}),
          },
        },
        ctx,
      ),
    ];
  }

  if (type === 'change_summary') {
    const changes = isRecord(line.changes) ? line.changes : {};
    const add = asNumber(changes.add) ?? 0;
    const change = asNumber(changes.change) ?? 0;
    const remove = asNumber(changes.remove) ?? 0;
    const operation = asString(changes.operation) ?? 'apply';
    const message =
      asString(line['@message']) ??
      `Terraform ${operation} summary: ${add} to add, ${change} to change, ${remove} to destroy`;

    return [
      buildEvent(
        {
          event_key: stableEventKey(['terraform', runId ?? '', 'change_summary', operation, add, change, remove]),
          source_type: 'terraform',
          execution_id: runId,
          event_time: eventTime,
          observed_time: observed,
          severity: 'info',
          category: 'provisioning',
          operation: `change_summary_${operation}`,
          message,
          attributes: {
            add,
            change,
            remove,
            tf_operation: operation,
          },
        },
        ctx,
      ),
    ];
  }

  // planned_change, apply_start, apply_complete, apply_errored
  // Never emit attribute values, plan files, or state: only address, action, severity, summary.
  const hook = isRecord(line.hook) ? line.hook : {};
  const change = isRecord(line.change) ? line.change : {};
  const resource = isRecord(hook.resource)
    ? hook.resource
    : isRecord(change.resource)
      ? change.resource
      : {};

  const addr = asString(resource.addr) ?? asString(resource.resource_name) ?? null;
  const resourceType = asString(resource.resource_type) ?? 'resource';
  const action = asString(hook.action) ?? asString(change.action) ?? type;
  const elapsedSeconds = asNumber(hook.elapsed_seconds);

  const severity: Severity =
    type === 'apply_errored' ? 'error' : action === 'delete' || action === 'replace' ? 'warning' : 'info';
  const summary =
    asString(line['@message']) ??
    `${addr ?? resourceType}: ${type} (${action})`;

  const service = resolveService(ctx, asString(resource.module), addr);

  return [
    buildEvent(
      {
        event_key: stableEventKey(['terraform', runId ?? '', type, addr ?? resourceType, action]),
        source_type: 'terraform',
        service,
        resource_kind: resourceType,
        resource_name: addr,
        execution_id: runId,
        event_time: eventTime,
        observed_time: observed,
        severity,
        category: 'provisioning',
        operation: type,
        message: summary,
        attributes: {
          action,
          ...(addr ? { resource_address: addr } : {}),
          ...(elapsedSeconds !== null ? { elapsed_seconds: elapsedSeconds } : {}),
        },
      },
      ctx,
    ),
  ];
}

export function normalizeTerraform(raw: unknown, ctx: AdapterContext): InfraEvent[] {
  const lines = parseJsonLines(raw);
  return lines.flatMap((line) => normalizeTerraformLine(line, ctx));
}
