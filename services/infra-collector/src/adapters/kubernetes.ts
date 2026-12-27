import {
  asNumber,
  asString,
  buildEvent,
  isRecord,
  nowIso,
  resolveService,
  stableEventKey,
  toIso,
} from '../redact.js';
import type { AdapterContext, InfraCategory, InfraEvent, Severity } from '../types.js';

const BLOCKED_KINDS = new Set(['secret', 'configmap']);

const EVENT_CLASSIFICATION: Record<string, { severity: Severity; category: InfraCategory }> = {
  backoff: { severity: 'warning', category: 'lifecycle' },
  crashloopbackoff: { severity: 'error', category: 'lifecycle' },
  oomkilling: { severity: 'critical', category: 'resource' },
  oomkilled: { severity: 'critical', category: 'resource' },
  failed: { severity: 'error', category: 'lifecycle' },
  failedscheduling: { severity: 'warning', category: 'scheduling' },
  failedmount: { severity: 'error', category: 'connectivity' },
  failedattachvolume: { severity: 'error', category: 'connectivity' },
  unhealthy: { severity: 'warning', category: 'health' },
  evicted: { severity: 'error', category: 'resource' },
  eviction: { severity: 'error', category: 'resource' },
  progressdeadlineexceeded: { severity: 'error', category: 'deployment' },
  imagepullbackoff: { severity: 'error', category: 'deployment' },
  errimagepull: { severity: 'error', category: 'deployment' },
  failedcreate: { severity: 'error', category: 'scheduling' },
  scalingreplicaset: { severity: 'info', category: 'deployment' },
  started: { severity: 'info', category: 'lifecycle' },
  created: { severity: 'info', category: 'lifecycle' },
  pulled: { severity: 'info', category: 'deployment' },
  killing: { severity: 'info', category: 'lifecycle' },
  scheduled: { severity: 'info', category: 'scheduling' },
  nodeready: { severity: 'info', category: 'health' },
  nodenotready: { severity: 'critical', category: 'health' },
};

function classifyK8sEvent(reason: string, type: string): { severity: Severity; category: InfraCategory } {
  const known = EVENT_CLASSIFICATION[reason.toLowerCase()];
  if (known) {
    return known;
  }
  if (type.toLowerCase() === 'warning') {
    return { severity: 'warning', category: 'lifecycle' };
  }
  return { severity: 'info', category: 'lifecycle' };
}

// Characters that Kubernetes uses in generated names.
const GENERATED = 'bcdfghjklmnpqrstvwxz2456789';
const POD_SUFFIX = new RegExp(`-(?:(?:[${GENERATED}]{6,10}-)?[${GENERATED}]{5}|\\d+)$`);
const REPLICA_SET_SUFFIX = new RegExp(`-[${GENERATED}]{6,10}$`);

/** The workload that owns a pod or replica set. Events carry no labels, and the generated names change on every rollout. */
function workloadOf(kind: string, name: string | null): string | null {
  switch (kind.toLowerCase()) {
    case 'pod':
      return name?.replace(POD_SUFFIX, '') ?? null;
    case 'replicaset':
      return name?.replace(REPLICA_SET_SUFFIX, '') ?? null;
    default:
      return name;
  }
}

function getMetadataLabels(obj: Record<string, unknown>): Record<string, unknown> {
  const meta = isRecord(obj.metadata) ? obj.metadata : {};
  return isRecord(meta.labels) ? meta.labels : {};
}

function normalizeK8sEventObject(raw: Record<string, unknown>, ctx: AdapterContext): InfraEvent[] {
  const meta = isRecord(raw.metadata) ? raw.metadata : {};
  const involved = isRecord(raw.involvedObject) ? raw.involvedObject : {};
  const involvedKind = asString(involved.kind) ?? '';
  if (BLOCKED_KINDS.has(involvedKind.toLowerCase())) {
    return [];
  }

  const namespace = asString(involved.namespace) ?? asString(meta.namespace) ?? ctx.namespace ?? null;
  const resourceName = asString(involved.name) ?? asString(meta.name) ?? null;
  const reason = asString(raw.reason) ?? 'Event';
  const eventType = asString(raw.type) ?? 'Normal';
  const message = asString(raw.message) ?? `${involvedKind || 'Resource'} ${resourceName ?? ''} ${reason}`.trim();
  const count = asNumber(raw.count);
  const observed = nowIso(ctx);
  const eventTime = toIso(raw.lastTimestamp ?? raw.eventTime ?? meta.creationTimestamp, observed);
  const labels = getMetadataLabels(raw);
  const { severity, category } = classifyK8sEvent(reason, eventType);

  const service = resolveService(
    ctx,
    asString(labels['app.kubernetes.io/name']),
    asString(labels.app),
    workloadOf(involvedKind, resourceName),
  );

  return [
    buildEvent(
      {
        event_key: stableEventKey([
          'k8s',
          ctx.cluster ?? '',
          namespace ?? '',
          involvedKind,
          resourceName ?? '',
          reason,
        ]),
        source_type: 'kubernetes',
        namespace,
        service,
        resource_kind: involvedKind || 'Event',
        resource_name: resourceName,
        workload: ['deployment', 'replicaset', 'pod'].includes(involvedKind.toLowerCase()) ? workloadOf(involvedKind, resourceName) : null,
        event_time: eventTime,
        observed_time: observed,
        severity,
        category,
        operation: reason,
        message,
        attributes: {
          k8s_event_type: eventType,
          ...(count !== null ? { count } : {}),
          ...(asString(involved.fieldPath) ? { field_path: asString(involved.fieldPath) } : {}),
        },
      },
      ctx,
    ),
  ];
}

function normalizePodStatus(raw: Record<string, unknown>, ctx: AdapterContext): InfraEvent[] {
  const meta = isRecord(raw.metadata) ? raw.metadata : {};
  const status = isRecord(raw.status) ? raw.status : {};
  const labels = getMetadataLabels(raw);
  const namespace = asString(meta.namespace) ?? ctx.namespace ?? null;
  const podName = asString(meta.name) ?? null;
  const nodeName = asString(isRecord(raw.spec) ? raw.spec.nodeName : null);
  const observed = nowIso(ctx);
  const service = resolveService(
    ctx,
    asString(labels['app.kubernetes.io/name']),
    asString(labels.app),
    workloadOf('pod', podName),
  );
  const events: InfraEvent[] = [];

  if (asString(status.reason)?.toLowerCase() === 'evicted') {
    events.push(
      buildEvent(
        {
          event_key: stableEventKey(['k8s', ctx.cluster ?? '', namespace ?? '', 'Pod', podName ?? '', 'Evicted']),
          source_type: 'kubernetes',
          namespace,
          service,
          resource_kind: 'Pod',
          resource_name: podName,
          host: nodeName,
          event_time: toIso(status.startTime, observed),
          observed_time: observed,
          severity: 'error',
          category: 'resource',
          operation: 'Evicted',
          message: asString(status.message) ?? `Pod ${podName ?? ''} was evicted`,
        },
        ctx,
      ),
    );
  }

  const conditions = Array.isArray(status.conditions) ? status.conditions : [];
  for (const cond of conditions) {
    if (!isRecord(cond)) {
      continue;
    }
    const condType = asString(cond.type);
    const condStatus = asString(cond.status);
    const reason = asString(cond.reason);
    if (condType === 'PodScheduled' && condStatus === 'False' && reason === 'Unschedulable') {
      events.push(
        buildEvent(
          {
            event_key: stableEventKey(['k8s', ctx.cluster ?? '', namespace ?? '', 'Pod', podName ?? '', 'FailedScheduling']),
            source_type: 'kubernetes',
            namespace,
            service,
            resource_kind: 'Pod',
            resource_name: podName,
            event_time: toIso(cond.lastTransitionTime, observed),
            observed_time: observed,
            severity: 'warning',
            category: 'scheduling',
            operation: 'FailedScheduling',
            message: asString(cond.message) ?? `Pod ${podName ?? ''} is unschedulable`,
          },
          ctx,
        ),
      );
    }
  }

  const containerLists = [
    ...(Array.isArray(status.initContainerStatuses) ? status.initContainerStatuses : []),
    ...(Array.isArray(status.containerStatuses) ? status.containerStatuses : []),
  ];

  for (const cs of containerLists) {
    if (!isRecord(cs)) {
      continue;
    }
    const containerName = asString(cs.name) ?? null;
    const restartCount = asNumber(cs.restartCount) ?? 0;
    const state = isRecord(cs.state) ? cs.state : {};
    const lastState = isRecord(cs.lastState) ? cs.lastState : {};

    const waiting = isRecord(state.waiting) ? state.waiting : null;
    if (waiting) {
      const reason = asString(waiting.reason) ?? '';
      if (reason === 'CrashLoopBackOff' || reason === 'ImagePullBackOff' || reason === 'ErrImagePull') {
        events.push(
          buildEvent(
            {
              event_key: stableEventKey([
                'k8s',
                ctx.cluster ?? '',
                namespace ?? '',
                'Pod',
                podName ?? '',
                containerName ?? '',
                reason,
              ]),
              source_type: 'kubernetes',
              namespace,
              service,
              resource_kind: 'Pod',
              resource_name: podName,
              container: containerName,
              host: nodeName,
              event_time: observed,
              observed_time: observed,
              severity: 'error',
              category: reason === 'CrashLoopBackOff' ? 'lifecycle' : 'deployment',
              operation: reason,
              message: asString(waiting.message) ?? `Container ${containerName ?? ''} in ${reason}`,
              attributes: {
                restart_count: restartCount,
              },
            },
            ctx,
          ),
        );
      }
    }

    const terminated = isRecord(lastState.terminated)
      ? lastState.terminated
      : isRecord(state.terminated)
        ? state.terminated
        : null;
    if (terminated && asString(terminated.reason) === 'OOMKilled') {
      events.push(
        buildEvent(
          {
            event_key: stableEventKey([
              'k8s',
              ctx.cluster ?? '',
              namespace ?? '',
              'Pod',
              podName ?? '',
              containerName ?? '',
              'OOMKilled',
            ]),
            source_type: 'kubernetes',
            namespace,
            service,
            resource_kind: 'Pod',
            resource_name: podName,
            container: containerName,
            host: nodeName,
            event_time: toIso(terminated.finishedAt, observed),
            observed_time: observed,
            severity: 'critical',
            category: 'resource',
            operation: 'OOMKilled',
            message: `Container ${containerName ?? ''} in pod ${podName ?? ''} was OOMKilled`,
            attributes: {
              exit_code: asNumber(terminated.exitCode) ?? 137,
              restart_count: restartCount,
            },
          },
          ctx,
        ),
      );
    }
  }

  return events;
}

function normalizeDeploymentStatus(raw: Record<string, unknown>, ctx: AdapterContext): InfraEvent[] {
  const meta = isRecord(raw.metadata) ? raw.metadata : {};
  const spec = isRecord(raw.spec) ? raw.spec : {};
  const status = isRecord(raw.status) ? raw.status : {};
  const labels = getMetadataLabels(raw);
  const namespace = asString(meta.namespace) ?? ctx.namespace ?? null;
  const name = asString(meta.name) ?? null;
  const observed = nowIso(ctx);
  const service = resolveService(
    ctx,
    asString(labels['app.kubernetes.io/name']),
    asString(labels.app),
    name,
  );
  const events: InfraEvent[] = [];

  const desired = asNumber(spec.replicas) ?? 1;
  const ready = asNumber(status.readyReplicas) ?? 0;
  const available = asNumber(status.availableReplicas) ?? 0;

  if (desired > 0 && ready < desired) {
    events.push(
      buildEvent(
        {
          event_key: stableEventKey([
            'k8s',
            ctx.cluster ?? '',
            namespace ?? '',
            'Deployment',
            name ?? '',
            'ReplicaMismatch',
          ]),
          source_type: 'kubernetes',
          namespace,
          service,
          resource_kind: 'Deployment',
          resource_name: name,
          workload: name,
          event_time: observed,
          observed_time: observed,
          severity: ready === 0 ? 'critical' : 'warning',
          category: 'deployment',
          operation: 'ReplicaMismatch',
          message: `Deployment ${name ?? ''} has ${ready}/${desired} ready replicas`,
          attributes: {
            desired_replicas: desired,
            ready_replicas: ready,
            available_replicas: available,
          },
        },
        ctx,
      ),
    );
  }

  const conditions = Array.isArray(status.conditions) ? status.conditions : [];
  for (const cond of conditions) {
    if (!isRecord(cond)) {
      continue;
    }
    const reason = asString(cond.reason);
    const condStatus = asString(cond.status);
    if (reason === 'ProgressDeadlineExceeded' && condStatus === 'False') {
      events.push(
        buildEvent(
          {
            event_key: stableEventKey([
              'k8s',
              ctx.cluster ?? '',
              namespace ?? '',
              'Deployment',
              name ?? '',
              'ProgressDeadlineExceeded',
            ]),
            source_type: 'kubernetes',
            namespace,
            service,
            resource_kind: 'Deployment',
            resource_name: name,
            workload: name,
            event_time: toIso(cond.lastUpdateTime ?? cond.lastTransitionTime, observed),
            observed_time: observed,
            severity: 'error',
            category: 'deployment',
            operation: 'ProgressDeadlineExceeded',
            message: asString(cond.message) ?? `Deployment ${name ?? ''} exceeded progress deadline`,
          },
          ctx,
        ),
      );
    }
  }

  return events;
}

export function normalizeKubernetes(raw: unknown, ctx: AdapterContext): InfraEvent[] {
  if (Array.isArray(raw)) {
    return raw.flatMap((item) => normalizeKubernetes(item, ctx));
  }
  if (!isRecord(raw)) {
    return [];
  }

  // Handle watch wrapper { type: 'ADDED'|'MODIFIED', object: {...} }
  if (isRecord(raw.object) && asString(raw.type)) {
    return normalizeKubernetes(raw.object, ctx);
  }

  const kind = (asString(raw.kind) ?? '').toLowerCase();

  // Never read Secrets or ConfigMaps
  if (BLOCKED_KINDS.has(kind)) {
    return [];
  }

  if (kind.endsWith('list') && Array.isArray(raw.items)) {
    // The API server leaves the kind out of list items; only the list names it.
    const itemKind = kind.slice(0, -'list'.length);
    return raw.items.flatMap((item) =>
      normalizeKubernetes(isRecord(item) && itemKind && !asString(item.kind) ? { ...item, kind: itemKind } : item, ctx),
    );
  }

  if (kind === 'event' || (asString(raw.reason) && isRecord(raw.involvedObject))) {
    return normalizeK8sEventObject(raw, ctx);
  }
  if (kind === 'pod') {
    return normalizePodStatus(raw, ctx);
  }
  if (kind === 'deployment') {
    return normalizeDeploymentStatus(raw, ctx);
  }

  return [];
}
