import {
  asString,
  buildDeploymentRecord,
  buildEvent,
  CHANGED_MASK,
  isRecord,
  isSecretLikeKey,
  nowIso,
  parseEnvironment,
  resolveService,
  sanitizeCommitSha,
  stableEventKey,
  toIso,
  truncate,
} from '../redact.js';
import type {
  AdapterContext,
  ConfigChange,
  DeploymentKind,
  DeploymentStatus,
  NormalizedItem,
} from '../types.js';

function sanitizeConfigChanges(
  rawChanges: unknown,
  allowedKeys?: Set<string>,
): ConfigChange[] {
  if (!Array.isArray(rawChanges)) {
    return [];
  }
  const results: ConfigChange[] = [];
  for (const item of rawChanges) {
    if (!isRecord(item)) {
      continue;
    }
    const key = asString(item.key);
    if (!key) {
      continue;
    }
    if (allowedKeys && allowedKeys.size > 0 && !allowedKeys.has(key)) {
      continue;
    }
    const secret = isSecretLikeKey(key);
    const rawBefore = item.before === null || item.before === undefined ? null : String(item.before);
    const rawAfter = item.after === null || item.after === undefined ? null : String(item.after);
    results.push({
      key: truncate(key, 128),
      before: secret ? (rawBefore === null ? null : CHANGED_MASK) : rawBefore,
      after: secret ? (rawAfter === null ? null : CHANGED_MASK) : rawAfter,
    });
  }
  return results;
}

function parseDeploymentKind(raw: string | null): DeploymentKind {
  const lower = (raw ?? 'deploy').toLowerCase();
  if (lower === 'rollback' || lower === 'config') {
    return lower;
  }
  return 'deploy';
}

function parseDeploymentStatus(raw: string | null): DeploymentStatus {
  const lower = (raw ?? 'succeeded').toLowerCase();
  if (lower === 'started' || lower === 'failed') {
    return lower;
  }
  return 'succeeded';
}

export function normalizeDeployment(raw: unknown, ctx: AdapterContext): NormalizedItem[] {
  if (!isRecord(raw)) {
    return [];
  }
  const service = resolveService(ctx, asString(raw.service));
  const revision = asString(raw.revision);
  if (!service || !revision) {
    return [];
  }
  const observed = nowIso(ctx);
  const environment = raw.environment ? parseEnvironment(asString(raw.environment) ?? undefined) : ctx.environment;
  const externalKey = asString(raw.external_key) ?? stableEventKey(['deployment', service, revision]);
  const kind = parseDeploymentKind(asString(raw.kind));
  const status = parseDeploymentStatus(asString(raw.status));
  const allowedKeys = Array.isArray(raw.allowed_keys)
    ? new Set(raw.allowed_keys.filter((k): k is string => typeof k === 'string'))
    : undefined;
  const configChanges = sanitizeConfigChanges(raw.config_changes, allowedKeys);

  const dep = buildDeploymentRecord(
    {
      external_key: externalKey,
      service,
      environment,
      kind,
      revision,
      previous_revision: asString(raw.previous_revision),
      commit_sha: sanitizeCommitSha(raw.commit_sha),
      image_digest: asString(raw.image_digest),
      status,
      ...(asString(raw.change_summary) ? { change_summary: asString(raw.change_summary)! } : {}),
      ...(configChanges.length > 0 ? { config_changes: configChanges } : {}),
      started_at: toIso(raw.started_at, observed),
      finished_at: raw.finished_at ? toIso(raw.finished_at, observed) : null,
    },
    ctx,
  );
  if (!dep) {
    return [];
  }

  return [
    dep,
    buildEvent(
      {
        event_key: stableEventKey(['deployment', service, revision, status]),
        source_type: 'deployment',
        service,
        revision,
        previous_revision: asString(raw.previous_revision),
        event_time: dep.started_at,
        observed_time: observed,
        severity: status === 'failed' ? 'error' : 'info',
        category: 'deployment',
        operation: `${kind}_${status}`,
        message: asString(raw.change_summary) ?? `Deployment ${kind} ${revision} for ${service} ${status}`,
      },
      ctx,
    ),
  ];
}

export function normalizeConfiguration(raw: unknown, ctx: AdapterContext): NormalizedItem[] {
  if (!isRecord(raw)) {
    return [];
  }
  const service = resolveService(ctx, asString(raw.service));
  if (!service) {
    return [];
  }
  const observed = nowIso(ctx);
  const revision = asString(raw.revision) ?? `cfg-${observed}`;
  const externalKey = asString(raw.external_key) ?? stableEventKey(['configuration', service, revision]);
  const allowedKeys = Array.isArray(raw.allowed_keys)
    ? new Set(raw.allowed_keys.filter((k): k is string => typeof k === 'string'))
    : undefined;

  let configChanges = sanitizeConfigChanges(raw.config_changes ?? raw.changes, allowedKeys);
  if (configChanges.length === 0 && isRecord(raw.values)) {
    const derived = Object.entries(raw.values).map(([key, value]) => ({
      key,
      before: null,
      after: value,
    }));
    configChanges = sanitizeConfigChanges(derived, allowedKeys);
  }
  if (configChanges.length === 0) {
    return [];
  }

  const summary =
    asString(raw.change_summary) ??
    `Configuration changed for ${service}: ${configChanges.map((c) => c.key).join(', ')}`;

  const items: NormalizedItem[] = [];
  const dep = buildDeploymentRecord(
    {
      external_key: externalKey,
      service,
      kind: 'config',
      revision,
      previous_revision: asString(raw.previous_revision),
      status: 'succeeded',
      change_summary: summary,
      config_changes: configChanges,
      started_at: toIso(raw.started_at ?? raw.timestamp, observed),
      finished_at: toIso(raw.finished_at ?? raw.timestamp, observed),
    },
    ctx,
  );
  if (dep) {
    items.push(dep);
  }

  const attrs: Record<string, unknown> = {};
  for (const c of configChanges.slice(0, 16)) {
    attrs[`config.${c.key}`] = c.after;
  }

  items.push(
    buildEvent(
      {
        event_key: stableEventKey(['configuration', service, revision, configChanges.map((c) => c.key).join(',')]),
        source_type: 'configuration',
        service,
        revision,
        previous_revision: asString(raw.previous_revision),
        event_time: toIso(raw.started_at ?? raw.timestamp, observed),
        observed_time: observed,
        severity: 'info',
        category: 'configuration',
        operation: 'config_changed',
        message: summary,
        attributes: attrs,
      },
      ctx,
    ),
  );

  return items;
}
