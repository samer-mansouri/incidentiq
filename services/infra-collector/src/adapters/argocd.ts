import {
  asNumber,
  asString,
  buildDeploymentRecord,
  buildEvent,
  isRecord,
  nowIso,
  resolveService,
  sanitizeCommitSha,
  stableEventKey,
  toIso,
} from '../redact.js';
import type { AdapterContext, DeploymentStatus, NormalizedItem, Severity } from '../types.js';

function mapArgoHealthSeverity(health: string): Severity {
  switch (health.toLowerCase()) {
    case 'degraded':
    case 'missing':
      return 'error';
    case 'progressing':
    case 'suspended':
      return 'warning';
    default:
      return 'info';
  }
}

function normalizeArgoApplication(raw: Record<string, unknown>, ctx: AdapterContext): NormalizedItem[] {
  const items: NormalizedItem[] = [];
  const meta = isRecord(raw.metadata) ? raw.metadata : {};
  const spec = isRecord(raw.spec) ? raw.spec : {};
  const dest = isRecord(spec.destination) ? spec.destination : {};
  const status = isRecord(raw.status) ? raw.status : {};
  const labels = isRecord(meta.labels) ? meta.labels : {};
  const observed = nowIso(ctx);

  const appName = asString(meta.name) ?? asString(raw.name) ?? 'application';
  const namespace = asString(dest.namespace) ?? asString(meta.namespace) ?? ctx.namespace ?? null;
  const service = resolveService(
    ctx,
    asString(labels['app.kubernetes.io/name']),
    appName,
  );

  // Sync status
  const sync = isRecord(status.sync) ? status.sync : {};
  const syncStatus = asString(sync.status);
  const syncRevision = asString(sync.revision);
  if (syncStatus === 'OutOfSync' || syncStatus === 'Synced') {
    items.push(
      buildEvent(
        {
          event_key: stableEventKey(['argocd', namespace ?? '', appName, 'sync', syncStatus, syncRevision ?? '']),
          source_type: 'argocd',
          namespace,
          service,
          resource_kind: 'Application',
          resource_name: appName,
          revision: syncRevision,
          event_time: observed,
          observed_time: observed,
          severity: syncStatus === 'OutOfSync' ? 'warning' : 'info',
          category: 'deployment',
          operation: `sync_${syncStatus.toLowerCase()}`,
          message: `ArgoCD application ${appName} sync status is ${syncStatus}${syncRevision ? ` at ${syncRevision}` : ''}`,
        },
        ctx,
      ),
    );
  }

  // Health status
  const health = isRecord(status.health) ? status.health : {};
  const healthStatus = asString(health.status);
  if (healthStatus && healthStatus !== 'Healthy') {
    items.push(
      buildEvent(
        {
          event_key: stableEventKey(['argocd', namespace ?? '', appName, 'health', healthStatus]),
          source_type: 'argocd',
          namespace,
          service,
          resource_kind: 'Application',
          resource_name: appName,
          revision: syncRevision,
          event_time: observed,
          observed_time: observed,
          severity: mapArgoHealthSeverity(healthStatus),
          category: 'health',
          operation: `health_${healthStatus.toLowerCase()}`,
          message: asString(health.message) ?? `ArgoCD application ${appName} health is ${healthStatus}`,
        },
        ctx,
      ),
    );
  }

  // Operation state
  const opState = isRecord(status.operationState) ? status.operationState : {};
  const phase = asString(opState.phase);
  if (phase) {
    const phaseLower = phase.toLowerCase();
    const depStatus: DeploymentStatus =
      phaseLower === 'succeeded' ? 'succeeded' : phaseLower === 'failed' || phaseLower === 'error' ? 'failed' : 'started';
    const opRev = syncRevision ?? asString(isRecord(opState.syncResult) ? opState.syncResult.revision : null) ?? 'unknown';

    if (service && (depStatus === 'failed' || depStatus === 'succeeded' || depStatus === 'started')) {
      const dep = buildDeploymentRecord(
        {
          external_key: stableEventKey(['argocd', namespace ?? '', appName, opRev, asString(opState.startedAt) ?? '']),
          service,
          kind: 'deploy',
          revision: opRev,
          commit_sha: sanitizeCommitSha(opRev),
          status: depStatus,
          change_summary: asString(opState.message) ?? `ArgoCD sync ${phase}`,
          started_at: toIso(opState.startedAt, observed),
          finished_at: depStatus === 'started' ? null : toIso(opState.finishedAt, observed),
        },
        ctx,
      );
      if (dep) {
        items.push(dep);
      }
    }

    if (depStatus === 'failed') {
      items.push(
        buildEvent(
          {
            event_key: stableEventKey(['argocd', namespace ?? '', appName, 'operation', phaseLower, opRev]),
            source_type: 'argocd',
            namespace,
            service,
            resource_kind: 'Application',
            resource_name: appName,
            revision: opRev,
            event_time: toIso(opState.finishedAt ?? opState.startedAt, observed),
            observed_time: observed,
            severity: 'error',
            category: 'deployment',
            operation: `operation_${phaseLower}`,
            message: asString(opState.message) ?? `ArgoCD operation ${phase} for ${appName}`,
          },
          ctx,
        ),
      );
    }
  }

  // Revision history
  const history = Array.isArray(status.history) ? status.history : [];
  for (let i = 0; i < history.length; i += 1) {
    const h = history[i];
    if (!isRecord(h)) {
      continue;
    }
    const rev = asString(h.revision);
    if (!rev || !service) {
      continue;
    }
    const prev = i > 0 && isRecord(history[i - 1]) ? asString(history[i - 1]!.revision) : null;
    const histId = asNumber(h.id) ?? i;
    const dep = buildDeploymentRecord(
      {
        external_key: stableEventKey(['argocd-history', namespace ?? '', appName, histId, rev]),
        service,
        kind: 'deploy',
        revision: rev,
        previous_revision: prev,
        commit_sha: sanitizeCommitSha(rev),
        status: 'succeeded',
        started_at: toIso(h.deployStartedAt ?? h.deployedAt, observed),
        finished_at: toIso(h.deployedAt, observed),
      },
      ctx,
    );
    if (dep) {
      items.push(dep);
    }
  }

  return items;
}

function normalizeArgoNotification(raw: Record<string, unknown>, ctx: AdapterContext): NormalizedItem[] {
  const observed = nowIso(ctx);
  const appName = asString(raw.app) ?? asString(raw.application) ?? 'application';
  const namespace = asString(raw.namespace) ?? ctx.namespace ?? null;
  const service = resolveService(ctx, asString(raw.service), appName);
  const eventType = asString(raw.event) ?? asString(raw.trigger) ?? 'notification';
  const health = asString(raw.health_status) ?? asString(raw.health);
  const syncStatus = asString(raw.sync_status) ?? asString(raw.sync);
  const revision = asString(raw.revision);
  const message =
    asString(raw.message) ??
    `ArgoCD notification ${eventType} for ${appName}${health ? ` (health=${health})` : ''}${syncStatus ? ` (sync=${syncStatus})` : ''}`;

  const lower = `${eventType} ${health ?? ''} ${syncStatus ?? ''}`.toLowerCase();
  const severity: Severity =
    lower.includes('fail') || lower.includes('degraded') || lower.includes('error')
      ? 'error'
      : lower.includes('outofsync') || lower.includes('warning')
        ? 'warning'
        : 'info';

  return [
    buildEvent(
      {
        event_key: stableEventKey(['argocd-webhook', namespace ?? '', appName, eventType, revision ?? '']),
        source_type: 'argocd',
        namespace,
        service,
        resource_kind: 'Application',
        resource_name: appName,
        revision,
        event_time: toIso(raw.timestamp, observed),
        observed_time: observed,
        severity,
        category: lower.includes('health') || lower.includes('degraded') ? 'health' : 'deployment',
        operation: eventType,
        message,
        attributes: {
          ...(health ? { health_status: health } : {}),
          ...(syncStatus ? { sync_status: syncStatus } : {}),
        },
      },
      ctx,
    ),
  ];
}

export function normalizeArgocd(raw: unknown, ctx: AdapterContext): NormalizedItem[] {
  if (!isRecord(raw)) {
    return [];
  }
  if (raw.kind === 'Application' || (isRecord(raw.metadata) && isRecord(raw.status))) {
    return normalizeArgoApplication(raw, ctx);
  }
  if (isRecord(raw.app) && isRecord(raw.app.metadata) && isRecord(raw.app.status)) {
    return normalizeArgoApplication(raw.app, ctx);
  }
  return normalizeArgoNotification(raw, ctx);
}
