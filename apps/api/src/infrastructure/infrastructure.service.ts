import { HttpStatus, Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { AuditService } from '../audit/audit.service';
import { ApiException } from '../common/api-exception';
import { decodeCursor, encodeCursor } from '../common/cursor';
import { assertContract } from '../common/schemas';
import { DatabaseService } from '../database/database.service';
import { isSensitiveKey, REDACTED, redactText, redactUnknown } from '../telemetry/redact';
import { hashKey, type SourceContext } from './source-key.guard';

export const SOURCE_TYPES = [
  'docker', 'kubernetes', 'terraform', 'ansible', 'helm', 'argocd', 'nginx',
  'postgresql', 'redis', 'linux', 'prometheus', 'deployment', 'configuration',
] as const;
const ENVIRONMENTS = ['simulation', 'staging', 'development', 'test'];
const ROTATION_GRACE_HOURS = 24;
const HEARTBEAT_STALE_MS = 120_000;
/** Repeats within this span are one event; the same failure on another day must not merge with it. */
const EPISODE_MS = 300_000;

/** A collector may only report the technology it was registered for; deployment and configuration records can come from any. */
const RELATED_TYPES: Record<string, string[]> = {
  deployment: ['deployment', 'configuration'],
  configuration: ['deployment', 'configuration'],
};

interface InfraEventInput {
  event_key: string; source_type: string; environment: string; cluster?: string | null; namespace?: string | null;
  service?: string | null; resource_kind?: string | null; resource_name?: string | null; workload?: string | null;
  container?: string | null; host?: string | null; event_time: string; observed_time: string; severity: string;
  category: string; operation: string; execution_id?: string | null; correlation_id?: string | null;
  trace_id?: string | null; span_id?: string | null; revision?: string | null; previous_revision?: string | null;
  message: string; attributes?: Record<string, unknown>;
}

export interface DeploymentInput {
  external_key: string; service: string; environment: string; kind: string; revision: string;
  previous_revision?: string | null; commit_sha?: string | null; image_digest?: string | null; status: string;
  change_summary?: string; config_changes?: Array<{ key: string; before: string | null; after: string | null }>;
  started_at: string; finished_at?: string | null;
}

export const EVENT_COLUMNS = `id, source_id, source_type, source_instance, environment, cluster, namespace, service_slug, resource_kind,
              resource_name, workload, container, host, event_time, last_seen_at, observed_time, severity, category, operation, revision,
              previous_revision, trace_id, message, attributes, occurrences`;

export interface EventFilters {
  source_type?: string; service?: string; severity?: string; category?: string; q?: string;
  from?: string; to?: string; limit?: string; cursor?: string;
}

const badRequest = (message: string) => new ApiException(HttpStatus.BAD_REQUEST, 'VALIDATION_ERROR', message);

function parseTime(value: string | undefined, name: string): string | null {
  if (!value) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw badRequest(`${name} must be an ISO date`);
  return new Date(ms).toISOString();
}

/** The secret sits in before/after while its name sits in `key`, so the name decides. */
function redactChanges(changes: DeploymentInput['config_changes'] = []) {
  const clean = (name: string, value: string | null) =>
    value === null ? null : isSensitiveKey(name) ? REDACTED : redactText(value);
  return changes.map((c) => ({ key: c.key, before: clean(c.key, c.before), after: clean(c.key, c.after) }));
}

function newKey() {
  const raw = `iqs_${randomBytes(24).toString('hex')}`;
  return { raw, prefix: raw.slice(0, 12), hash: hashKey(raw) };
}

@Injectable()
export class InfrastructureService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  async ingestEvents(source: SourceContext, body: unknown) {
    const { events } = assertContract<{ events: InfraEventInput[] }>('infra-event-batch', body);
    const allowed = RELATED_TYPES[source.sourceType] ?? [source.sourceType];
    if (events.some((e) => !allowed.includes(e.source_type))) {
      throw new ApiException(HttpStatus.FORBIDDEN, 'SOURCE_TYPE_MISMATCH', `This key only accepts ${allowed.join(', ')} events`);
    }
    const clean = events.map((e) => ({
      ...e,
      event_key: `${e.event_key}@${Math.floor(Date.parse(e.event_time) / EPISODE_MS)}`,
      event_time: new Date(e.event_time).toISOString(),
      // Identity comes from the registration, not from the payload.
      environment: source.environment,
      cluster: source.cluster ?? e.cluster ?? null,
      message: redactText(e.message),
      attributes: redactUnknown(e.attributes ?? {}),
    }));
    // A batch may repeat a key; ON CONFLICT cannot touch the same row twice in one statement.
    const byKey = new Map<string, (typeof clean)[number] & { repeats: number; last: string }>();
    for (const e of clean) {
      const seen = byKey.get(e.event_key);
      if (seen) {
        seen.repeats += 1;
        if (e.event_time > seen.last) seen.last = e.event_time;
      } else byKey.set(e.event_key, { ...e, repeats: 1, last: e.event_time });
    }
    const res = await this.db.query<{ inserted: boolean }>(
      `INSERT INTO platform.infra_events
         (project_id, source_id, event_key, source_type, source_instance, environment, cluster, namespace, service_slug,
          resource_kind, resource_name, workload, container, host, event_time, observed_time, severity, category,
          operation, execution_id, correlation_id, trace_id, span_id, revision, previous_revision, message, attributes,
          occurrences, last_seen_at)
       SELECT $1, $2, e.event_key, e.source_type, $3, e.environment, e.cluster, e.namespace, e.service, e.resource_kind,
              e.resource_name, e.workload, e.container, e.host, e.event_time, e.observed_time, e.severity, e.category,
              e.operation, e.execution_id, e.correlation_id, e.trace_id, e.span_id, e.revision, e.previous_revision,
              e.message, COALESCE(e.attributes, '{}'::jsonb), e.repeats, e.last
       FROM jsonb_to_recordset($4::jsonb) AS e(
         event_key text, source_type text, environment text, cluster text, namespace text, service text,
         resource_kind text, resource_name text, workload text, container text, host text, event_time timestamptz,
         observed_time timestamptz, severity text, category text, operation text, execution_id text, correlation_id text,
         trace_id text, span_id text, revision text, previous_revision text, message text, attributes jsonb,
         repeats int, last timestamptz)
       ON CONFLICT (project_id, source_id, event_key) DO UPDATE
         SET occurrences = platform.infra_events.occurrences
               + CASE WHEN EXCLUDED.last_seen_at > platform.infra_events.last_seen_at THEN EXCLUDED.occurrences ELSE 0 END,
             last_seen_at = GREATEST(platform.infra_events.last_seen_at, EXCLUDED.last_seen_at)
       RETURNING (xmax = 0) AS inserted`,
      [source.projectId, source.sourceId, source.sourceInstance, JSON.stringify([...byKey.values()])],
    );
    await this.db.query(
      `UPDATE platform.event_sources SET last_event_at = now(), last_heartbeat_at = now() WHERE id = $1 AND project_id = $2`,
      [source.sourceId, source.projectId],
    );
    const inserted = res.rows.filter((r) => r.inserted).length;
    return { accepted: events.length, inserted, repeated: events.length - inserted };
  }

  async recordDeployment(source: SourceContext, body: unknown) {
    const d = assertContract<DeploymentInput>('deployment-record', body);
    const res = await this.db.query<{ id: string }>(
      `INSERT INTO platform.deployments
         (project_id, external_key, service_slug, environment, kind, revision, previous_revision, commit_sha, image_digest,
          status, change_summary, config_changes, source, started_at, finished_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14,$15)
       ON CONFLICT (project_id, external_key) DO UPDATE
         SET status = EXCLUDED.status, finished_at = COALESCE(EXCLUDED.finished_at, platform.deployments.finished_at)
       RETURNING id`,
      [
        source.projectId, d.external_key, d.service, source.environment, d.kind, d.revision, d.previous_revision ?? null,
        d.commit_sha ?? null, d.image_digest ?? null, d.status, redactText(d.change_summary ?? ''),
        JSON.stringify(redactChanges(d.config_changes)), `${source.sourceType}:${source.sourceInstance}`,
        d.started_at, d.finished_at ?? null,
      ],
    );
    return { id: res.rows[0]!.id };
  }

  async heartbeat(source: SourceContext, body: Record<string, unknown>) {
    const count = (key: string) => {
      const n = Number(body?.[key]);
      return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
    };
    const text = (key: string, max: number) =>
      typeof body?.[key] === 'string' ? redactText(body[key] as string).slice(0, max) : null;
    const health = {
      collector_version: text('collector_version', 64),
      queue_depth: count('queue_depth'),
      delivered: count('delivered'),
      dropped: count('dropped'),
      last_error: text('last_error', 300),
    };
    await this.db.query(
      `UPDATE platform.event_sources SET health = $3::jsonb, last_heartbeat_at = now() WHERE id = $1 AND project_id = $2`,
      [source.sourceId, source.projectId, JSON.stringify(health)],
    );
    return { ok: true };
  }

  async listSources(projectId: string, now = Date.now()) {
    const res = await this.db.query(
      `SELECT s.id, s.name, s.source_type, s.source_instance, s.environment, s.cluster, s.key_prefix, s.health,
              s.last_event_at, s.last_heartbeat_at, s.revoked_at, s.created_at, count(e.id)::int AS event_count
       FROM platform.event_sources s
       LEFT JOIN platform.infra_events e ON e.source_id = s.id AND e.project_id = s.project_id
       WHERE s.project_id = $1 GROUP BY s.id ORDER BY s.name`,
      [projectId],
    );
    return {
      items: res.rows.map((r) => ({
        ...r,
        // A silent collector is reported as such: no events is not the same as no problems.
        state: r.revoked_at
          ? 'revoked'
          : !r.last_heartbeat_at
            ? 'never_seen'
            : now - new Date(r.last_heartbeat_at).getTime() > HEARTBEAT_STALE_MS
              ? 'silent'
              : (r.health?.dropped ?? 0) > 0 || r.health?.last_error
                ? 'degraded'
                : 'reporting',
      })),
    };
  }

  async createSource(projectId: string, actorId: string, body: Record<string, unknown>) {
    const str = (key: string, max: number, required = true): string | null => {
      const v = body?.[key];
      if (typeof v === 'string' && v.trim() && v.trim().length <= max) return v.trim();
      if (!required && (v === undefined || v === null || v === '')) return null;
      throw badRequest(`${key} must be 1 to ${max} characters`);
    };
    const type = str('source_type', 32)!;
    if (!(SOURCE_TYPES as readonly string[]).includes(type)) throw badRequest(`source_type must be one of ${SOURCE_TYPES.join(', ')}`);
    const environment = str('environment', 32)!;
    if (!ENVIRONMENTS.includes(environment)) throw badRequest(`environment must be one of ${ENVIRONMENTS.join(', ')}`);
    const key = newKey();
    const res = await this.db.query<{ id: string }>(
      `INSERT INTO platform.event_sources
         (project_id, name, source_type, source_instance, environment, cluster, key_prefix, key_hash, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (project_id, name) DO NOTHING RETURNING id`,
      [projectId, str('name', 80), type, str('source_instance', 128), environment, str('cluster', 128, false), key.prefix, key.hash, actorId],
    );
    if (!res.rows[0]) throw new ApiException(HttpStatus.CONFLICT, 'CONFLICT', 'A source with this name already exists');
    const id = res.rows[0].id;
    await this.audit.recordEvent({
      projectId, actorId, actorType: 'user', action: 'event_source.created', resourceType: 'event_source', resourceId: id,
      metadata: { source_type: type },
    });
    return { id, key: key.raw, key_prefix: key.prefix };
  }

  async rotateKey(projectId: string, actorId: string, sourceId: string) {
    const key = newKey();
    const res = await this.db.query<{ previous_key_expires_at: Date }>(
      `UPDATE platform.event_sources
       SET previous_key_hash = key_hash, previous_key_expires_at = now() + make_interval(hours => $5),
           key_hash = $3, key_prefix = $4
       WHERE id = $1 AND project_id = $2 AND revoked_at IS NULL RETURNING previous_key_expires_at`,
      [sourceId, projectId, key.hash, key.prefix, ROTATION_GRACE_HOURS],
    );
    if (!res.rows[0]) throw new ApiException(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'Source not found or revoked');
    await this.audit.recordEvent({
      projectId, actorId, actorType: 'user', action: 'event_source.key_rotated', resourceType: 'event_source', resourceId: sourceId,
    });
    return { id: sourceId, key: key.raw, key_prefix: key.prefix, previous_key_valid_until: res.rows[0].previous_key_expires_at };
  }

  async revokeSource(projectId: string, actorId: string, sourceId: string) {
    const res = await this.db.query(
      `UPDATE platform.event_sources SET revoked_at = COALESCE(revoked_at, now()), previous_key_hash = NULL
       WHERE id = $1 AND project_id = $2 RETURNING id`,
      [sourceId, projectId],
    );
    if (!res.rows[0]) throw new ApiException(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'Source not found');
    await this.audit.recordEvent({
      projectId, actorId, actorType: 'user', action: 'event_source.revoked', resourceType: 'event_source', resourceId: sourceId,
    });
    return { id: sourceId, revoked: true };
  }

  async listEvents(projectId: string, f: EventFilters) {
    const params: unknown[] = [projectId];
    const where = ['project_id = $1'];
    const add = (sql: string, value: unknown) => {
      params.push(value);
      where.push(sql.replace('?', `$${params.length}`));
    };
    if (f.source_type) add('source_type = ?', f.source_type);
    if (f.service) add('service_slug = ?', f.service);
    if (f.severity) add('severity = ?', f.severity);
    if (f.category) add('category = ?', f.category);
    if (f.q) add(`message ILIKE '%' || ? || '%'`, f.q.slice(0, 200).replace(/[\\%_]/g, '\\$&'));
    const from = parseTime(f.from, 'from');
    const to = parseTime(f.to, 'to');
    if (from) add('last_seen_at >= ?::timestamptz', from);
    if (to) add('event_time <= ?::timestamptz', to);
    if (f.cursor) {
      const c = decodeCursor(f.cursor);
      if (!c) throw badRequest('cursor is invalid');
      params.push(c.ts, c.id);
      where.push(`(last_seen_at, id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`);
    }
    const limit = Math.min(Math.max(Number.parseInt(f.limit ?? '50', 10) || 50, 1), 200);
    const res = await this.db.query(
      `SELECT id, source_id, source_type, source_instance, environment, cluster, namespace, service_slug, resource_kind,
              resource_name, workload, container, host, event_time, last_seen_at, 
              to_char(last_seen_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at, observed_time, severity, category, operation, revision,
              previous_revision, trace_id, message, attributes, occurrences
       FROM platform.infra_events WHERE ${where.join(' AND ')}
       ORDER BY last_seen_at DESC, id DESC LIMIT ${limit + 1}`,
      params,
    );
    const page = res.rows.slice(0, limit);
    const last = page[page.length - 1];
    const more = res.rows.length > limit;
    return {
      items: page.map(({ cursor_at: _cursor, ...row }) => row),
      has_more: more,
      next_cursor: more && last ? encodeCursor({ ts: String(last.cursor_at), id: String(last.id) }) : null,
    };
  }

  async listDeployments(projectId: string, opts: { service?: string; from?: string; to?: string; limit?: number } = {}) {
    const res = await this.db.query(
      `SELECT id, service_slug, environment, kind, revision, previous_revision, commit_sha, image_digest, status,
              change_summary, config_changes, source, started_at, finished_at
       FROM platform.deployments
       WHERE project_id = $1 AND ($2::text IS NULL OR service_slug = $2)
         AND ($3::timestamptz IS NULL OR started_at >= $3) AND ($4::timestamptz IS NULL OR started_at <= $4)
       ORDER BY started_at DESC LIMIT $5`,
      [projectId, opts.service ?? null, parseTime(opts.from, 'from'), parseTime(opts.to, 'to'), Math.min(Math.max(opts.limit ?? 50, 1), 200)],
    );
    return { items: res.rows };
  }
}
