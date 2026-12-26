import {
  asNumber,
  asString,
  buildDeploymentRecord,
  buildEvent,
  isRecord,
  nowIso,
  resolveService,
  stableEventKey,
  toIso,
} from '../redact.js';
import type { AdapterContext, DeploymentKind, DeploymentStatus, NormalizedItem } from '../types.js';

function mapHelmStatus(status: string): DeploymentStatus {
  const lower = status.toLowerCase();
  if (lower === 'deployed' || lower === 'superseded') {
    return 'succeeded';
  }
  if (lower === 'failed') {
    return 'failed';
  }
  return 'started';
}

function mapHelmKind(status: string, description: string): DeploymentKind {
  if (description.toLowerCase().includes('rollback') || status.toLowerCase().includes('rollback')) {
    return 'rollback';
  }
  return 'deploy';
}

function normalizeHelmEntry(entry: Record<string, unknown>, ctx: AdapterContext): NormalizedItem[] {
  const items: NormalizedItem[] = [];
  const observed = nowIso(ctx);
  // helm status -o json nests info under .info; helm history -o json is flat
  const info = isRecord(entry.info) ? entry.info : {};
  const releaseName = asString(entry.name) ?? asString(entry.release) ?? null;
  const namespace = asString(entry.namespace) ?? ctx.namespace ?? null;
  const revisionNum = asNumber(entry.revision) ?? asNumber(entry.version);
  const revision = revisionNum !== null ? `r${revisionNum}` : asString(entry.revision) ?? 'r1';
  const statusRaw = (asString(entry.status) ?? asString(info.status) ?? 'unknown').toLowerCase();
  const description = asString(entry.description) ?? asString(info.description) ?? `Helm status: ${statusRaw}`;
  const chart = asString(entry.chart) ?? asString(entry.app_version) ?? null;
  const appVersion = asString(entry.app_version) ?? null;
  const updated = asString(entry.updated) ?? asString(info.last_deployed) ?? observed;
  const firstDeployed = asString(info.first_deployed) ?? updated;
  const service = resolveService(ctx, releaseName) ?? 'unknown-service';

  const status = mapHelmStatus(statusRaw);
  const kind = mapHelmKind(statusRaw, description);
  const previousRevision = revisionNum !== null && revisionNum > 1 ? `r${revisionNum - 1}` : null;

  // Never include values, config, or manifest fields from helm output
  const dep = buildDeploymentRecord(
    {
      external_key: stableEventKey(['helm', namespace ?? '', releaseName ?? service, revision]),
      service,
      kind,
      revision,
      previous_revision: previousRevision,
      status,
      change_summary: description,
      started_at: toIso(firstDeployed, observed),
      finished_at: status === 'started' ? null : toIso(updated, observed),
    },
    ctx,
  );
  if (dep) {
    items.push(dep);
  }

  if (statusRaw === 'failed' || statusRaw.startsWith('pending')) {
    items.push(
      buildEvent(
        {
          event_key: stableEventKey(['helm', namespace ?? '', releaseName ?? service, revision, statusRaw]),
          source_type: 'helm',
          namespace,
          service,
          resource_kind: 'HelmRelease',
          resource_name: releaseName,
          revision,
          previous_revision: previousRevision,
          event_time: toIso(updated, observed),
          observed_time: observed,
          severity: statusRaw === 'failed' ? 'error' : 'warning',
          category: 'deployment',
          operation: `helm_${statusRaw}`,
          message: `Helm release ${releaseName ?? service} revision ${revision} is ${statusRaw}: ${description}`,
          attributes: {
            release_status: statusRaw,
            ...(chart ? { chart } : {}),
            ...(appVersion ? { app_version: appVersion } : {}),
          },
        },
        ctx,
      ),
    );
  }

  return items;
}

export function normalizeHelm(raw: unknown, ctx: AdapterContext): NormalizedItem[] {
  if (Array.isArray(raw)) {
    return raw.filter(isRecord).flatMap((entry) => normalizeHelmEntry(entry, ctx));
  }
  if (isRecord(raw)) {
    if (Array.isArray(raw.history)) {
      return raw.history.filter(isRecord).flatMap((entry) => normalizeHelmEntry(entry, ctx));
    }
    return normalizeHelmEntry(raw, ctx);
  }
  return [];
}
