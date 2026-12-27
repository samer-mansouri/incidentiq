import {
  asNumber,
  asString,
  buildEvent,
  isRecord,
  nowIso,
  resolveService,
  sanitizeServiceSlug,
  stableEventKey,
  stripReplicaSuffix,
  toIso,
} from '../redact.js';

function resolveDockerService(
  ctx: AdapterContext,
  containerName: string | null,
  composeService: string | null,
  k8sAppName: string | null,
): string | null {
  for (const candidate of [containerName, composeService, k8sAppName]) {
    if (!candidate) {
      continue;
    }
    const mapped = ctx.serviceMap[candidate] ?? ctx.serviceMap[candidate.toLowerCase()];
    if (mapped) {
      const slug = sanitizeServiceSlug(mapped);
      if (slug) {
        return slug;
      }
    }
  }
  return resolveService(
    ctx,
    composeService,
    k8sAppName,
    containerName ? stripReplicaSuffix(containerName) : null,
  );
}
import type { AdapterContext, InfraCategory, InfraEvent, Severity } from '../types.js';

const ALLOWLISTED_ACTIONS = new Set([
  'die',
  'oom',
  'kill',
  'restart',
  'start',
  'stop',
  'pause',
  'unpause',
  'pull',
  'connect',
  'disconnect',
  'mount',
  'unmount',
  'error',
]);

function labelsMatchFilter(
  labels: Record<string, unknown>,
  filter?: Record<string, string>,
): boolean {
  // The monitoring stack shares the Compose project of what it watches, but it is not part of the application.
  if (labels['incidentiq.monitored'] === 'false') {
    return false;
  }
  if (!filter || Object.keys(filter).length === 0) {
    return true;
  }
  for (const [k, expected] of Object.entries(filter)) {
    if (String(labels[k] ?? '') !== expected) {
      return false;
    }
  }
  return true;
}

function extractLabels(attrs: Record<string, unknown>): Record<string, unknown> {
  // Docker Engine event attributes carry container labels directly at Actor.Attributes
  return attrs;
}

export function normalizeDockerEvent(raw: unknown, ctx: AdapterContext): InfraEvent[] {
  if (!isRecord(raw)) {
    return [];
  }
  const type = (asString(raw.Type) ?? '').toLowerCase();
  const rawAction = asString(raw.Action) ?? asString(raw.status) ?? '';
  if (!rawAction) {
    return [];
  }

  const actionLower = rawAction.toLowerCase();
  const actor = isRecord(raw.Actor) ? raw.Actor : {};
  const attrs = isRecord(actor.Attributes) ? extractLabels(actor.Attributes) : {};
  const actorId = asString(actor.ID) ?? asString(raw.id) ?? '';
  const containerName = (asString(attrs.name) ?? '').replace(/^\/+/, '') || null;
  const composeService = asString(attrs['com.docker.compose.service']);
  const image = asString(attrs.image) ?? asString(raw.from);
  const exitCode = asNumber(attrs.exitCode);
  const observed = nowIso(ctx);
  const eventTime = toIso(raw.timeNano ?? raw.time, observed);

  const isHealth = actionLower.startsWith('health_status:');
  const isPullFailure =
    type === 'image' && (actionLower.includes('pull') && (actionLower.includes('fail') || actionLower.includes('error') || asString(attrs.error) !== null));
  const isNetworkError =
    type === 'network' && (actionLower === 'connect' || actionLower === 'disconnect' || actionLower === 'error') && (asString(attrs.error) !== null || actionLower === 'error');
  const isVolumeError =
    type === 'volume' && (actionLower === 'mount' || actionLower === 'unmount' || actionLower === 'error') && (asString(attrs.error) !== null || actionLower === 'error');

  if (type === 'container' || !type) {
    if (!labelsMatchFilter(attrs, ctx.labelFilter)) {
      return [];
    }
    if (!isHealth && !ALLOWLISTED_ACTIONS.has(actionLower)) {
      return [];
    }
  } else if (!isPullFailure && !isNetworkError && !isVolumeError) {
    return [];
  }

  let severity: Severity = 'info';
  let category: InfraCategory = 'lifecycle';
  let operation = actionLower;
  let message = '';
  const errorDetail = asString(attrs.error);

  if (isHealth) {
    const status = actionLower.slice('health_status:'.length).trim();
    category = 'health';
    operation = `health_${status}`;
    if (status === 'unhealthy') {
      severity = 'error';
      message = `Container ${containerName ?? actorId.slice(0, 12)} reported unhealthy`;
    } else if (status === 'healthy') {
      severity = 'info';
      message = `Container ${containerName ?? actorId.slice(0, 12)} reported healthy`;
    } else {
      return [];
    }
  } else if (isPullFailure) {
    severity = 'error';
    category = 'deployment';
    operation = 'image_pull_failed';
    message = `Image pull failed for ${image ?? actorId}${errorDetail ? `: ${errorDetail}` : ''}`;
  } else if (isNetworkError || isVolumeError) {
    severity = 'error';
    category = 'connectivity';
    operation = `${type}_${actionLower}_error`;
    message = `${type} ${actionLower} error on ${asString(attrs.name) ?? actorId.slice(0, 12)}${errorDetail ? `: ${errorDetail}` : ''}`;
  } else {
    switch (actionLower) {
      case 'oom':
        severity = 'critical';
        category = 'resource';
        message = `Container ${containerName ?? actorId.slice(0, 12)} killed by OOM`;
        break;
      case 'die':
        severity = exitCode !== null && exitCode !== 0 ? (exitCode === 137 ? 'critical' : 'error') : 'info';
        category = 'lifecycle';
        message = `Container ${containerName ?? actorId.slice(0, 12)} exited${exitCode !== null ? ` with code ${exitCode}` : ''}`;
        break;
      case 'kill':
        severity = 'warning';
        category = 'lifecycle';
        message = `Container ${containerName ?? actorId.slice(0, 12)} received kill signal${asString(attrs.signal) ? ` ${asString(attrs.signal)}` : ''}`;
        break;
      case 'restart':
        severity = 'warning';
        category = 'lifecycle';
        message = `Container ${containerName ?? actorId.slice(0, 12)} restarted`;
        break;
      case 'pause':
        // A paused process keeps its connections open but answers nothing, so its callers only see timeouts.
        severity = 'error';
        category = 'lifecycle';
        message = `Container ${containerName ?? actorId.slice(0, 12)} paused; its processes do not run`;
        break;
      case 'unpause':
        severity = 'info';
        category = 'lifecycle';
        message = `Container ${containerName ?? actorId.slice(0, 12)} resumed`;
        break;
      case 'stop':
        severity = 'info';
        category = 'lifecycle';
        message = `Container ${containerName ?? actorId.slice(0, 12)} stopped`;
        break;
      case 'start':
        severity = 'info';
        category = 'lifecycle';
        message = `Container ${containerName ?? actorId.slice(0, 12)} started`;
        break;
      default:
        if (!errorDetail) {
          return [];
        }
        severity = 'error';
        category = 'lifecycle';
        message = `Container ${containerName ?? actorId.slice(0, 12)} ${actionLower}: ${errorDetail}`;
    }
  }

  const service = resolveDockerService(
    ctx,
    containerName,
    composeService,
    asString(attrs['app.kubernetes.io/name']),
  );
  const resourceName = containerName ?? asString(attrs.name) ?? (actorId ? actorId.slice(0, 12) : null);

  return [
    buildEvent(
      {
        event_key: stableEventKey([
          'docker',
          ctx.host ?? '',
          type || 'container',
          resourceName ?? actorId.slice(0, 12),
          operation,
          exitCode ?? '',
        ]),
        source_type: 'docker',
        service,
        resource_kind: type || 'container',
        resource_name: resourceName,
        container: containerName,
        event_time: eventTime,
        observed_time: observed,
        severity,
        category,
        operation,
        message,
        attributes: {
          ...(exitCode !== null ? { exit_code: exitCode } : {}),
          ...(image ? { image } : {}),
          ...(composeService ? { compose_service: composeService } : {}),
          ...(asString(attrs.signal) ? { signal: asString(attrs.signal) } : {}),
          ...(actorId ? { actor_id: actorId.slice(0, 12) } : {}),
          ...(errorDetail ? { error: errorDetail } : {}),
        },
      },
      ctx,
    ),
  ];
}

const CFS_PERIOD_MS = 100;
const MIN_THROTTLE_SPAN_MS = 5_000;

export function normalizeDockerStats(
  raw: unknown,
  ctx: AdapterContext,
  containerMeta?: { name?: string; labels?: Record<string, unknown> },
): InfraEvent[] {
  if (!isRecord(raw)) {
    return [];
  }
  const labels = containerMeta?.labels ?? (isRecord(raw.labels) ? raw.labels : {});
  if (!labelsMatchFilter(labels, ctx.labelFilter)) {
    return [];
  }
  const containerName = (containerMeta?.name ?? asString(raw.name) ?? '').replace(/^\/+/, '') || null;
  const composeService = asString(labels['com.docker.compose.service']);
  const service = resolveDockerService(
    ctx,
    containerName,
    composeService,
    asString(labels['app.kubernetes.io/name']),
  );
  const observed = nowIso(ctx);
  const eventTime = toIso(raw.read, observed);
  const events: InfraEvent[] = [];

  const memStats = isRecord(raw.memory_stats) ? raw.memory_stats : {};
  const memUsage = asNumber(memStats.usage);
  const memStatsInner = isRecord(memStats.stats) ? memStats.stats : {};
  const cache = asNumber(memStatsInner.inactive_file) ?? asNumber(memStatsInner.cache) ?? 0;
  const memLimit = asNumber(memStats.limit);
  if (memUsage !== null && memLimit !== null && memLimit > 0) {
    const workingSet = Math.max(0, memUsage - cache);
    const ratio = workingSet / memLimit;
    if (ratio >= 0.9) {
      const pct = Math.round(ratio * 1000) / 10;
      events.push(
        buildEvent(
          {
            event_key: stableEventKey(['docker', ctx.host ?? '', containerName ?? 'unknown', 'memory_pressure']),
            source_type: 'docker',
            service,
            resource_kind: 'container',
            resource_name: containerName,
            container: containerName,
            event_time: eventTime,
            observed_time: observed,
            severity: ratio >= 0.96 ? 'critical' : 'warning',
            category: 'resource',
            operation: 'memory_high',
            message: `Container ${containerName ?? 'unknown'} memory utilization at ${pct}% of limit`,
            attributes: {
              memory_usage_bytes: workingSet,
              memory_limit_bytes: memLimit,
              memory_percent: pct,
            },
          },
          ctx,
        ),
      );
    }
  }

  // The share of elapsed time in which the container was held back. The share of its active periods would
  // report an idle container as throttled after a single burst. Docker's own pair of readings is one second
  // apart, which is too short, so the poller passes the reading of its previous poll.
  const elapsedMs = Date.parse(asString(raw.read) ?? '') - Date.parse(asString(raw.preread) ?? '');
  const cpuStats = isRecord(raw.cpu_stats) ? raw.cpu_stats : null;
  const preCpuStats = isRecord(raw.precpu_stats) ? raw.precpu_stats : null;
  const throttling = cpuStats && isRecord(cpuStats.throttling_data) ? cpuStats.throttling_data : null;
  const preThrottling =
    preCpuStats && isRecord(preCpuStats.throttling_data) ? preCpuStats.throttling_data : null;
  const curPeriods = throttling ? asNumber(throttling.periods) : null;
  const prePeriods = preThrottling ? asNumber(preThrottling.periods) : null;
  const curThrottled = throttling ? asNumber(throttling.throttled_periods) : null;
  const preThrottled = preThrottling ? asNumber(preThrottling.throttled_periods) : null;

  if (curPeriods !== null && prePeriods !== null && curThrottled !== null && preThrottled !== null) {
    const periods = curPeriods - prePeriods;
    const throttled = curThrottled - preThrottled;
    if (periods > 0 && throttled >= 0 && elapsedMs >= MIN_THROTTLE_SPAN_MS) {
      const ratio = Math.min(1, throttled / (elapsedMs / CFS_PERIOD_MS));
      if (ratio >= 0.2) {
        const pct = Math.round(ratio * 1000) / 10;
        events.push(
          buildEvent(
            {
              event_key: stableEventKey(['docker', ctx.host ?? '', containerName ?? 'unknown', 'cpu_throttled']),
              source_type: 'docker',
              service,
              resource_kind: 'container',
              resource_name: containerName,
              container: containerName,
              event_time: eventTime,
              observed_time: observed,
              severity: ratio >= 0.5 ? 'error' : 'warning',
              category: 'resource',
              operation: 'cpu_throttled',
              message: `Container ${containerName ?? 'unknown'} was CPU throttled ${pct}% of the time`,
              attributes: {
                cpu_periods: periods,
                cpu_throttled_periods: throttled,
                cpu_throttled_percent: pct,
                span_seconds: Math.round(elapsedMs / 1000),
              },
            },
            ctx,
          ),
        );
      }
    }
  }

  return events;
}

export function normalizeDocker(raw: unknown, ctx: AdapterContext): InfraEvent[] {
  if (isRecord(raw) && (isRecord(raw.memory_stats) || isRecord(raw.cpu_stats))) {
    return normalizeDockerStats(raw, ctx);
  }
  return normalizeDockerEvent(raw, ctx);
}
