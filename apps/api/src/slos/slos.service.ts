import { HttpStatus, Injectable } from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { ApiException } from '../common/api-exception';
import { DatabaseService } from '../database/database.service';
import {
  type BurnRates,
  classifySloAlert,
  computeBurnRate,
  computeErrorBudgetRemaining,
  computeSli,
  type SloAlertLevel,
  type SloIndicator,
} from './slos.math';
import { REQUESTS_CTE } from '../telemetry/requests-sql';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const RELIABILITY_RANGES = {
  '24h': 86_400,
  '7d': 604_800,
  '30d': 2_592_000,
} as const;

export type ReliabilityRange = keyof typeof RELIABILITY_RANGES;

export interface SloRecord {
  id: string;
  project_id: string;
  service_slug: string;
  name: string;
  indicator: SloIndicator;
  objective: number;
  latency_threshold_ms: number | null;
  window_hours: number;
  created_by: string | null;
  created_at: string;
}

export interface SloReportItem {
  slo: SloRecord;
  good: number;
  total: number;
  sli: number | null;
  objective: number;
  error_budget_remaining: number | null;
  burn_rate: BurnRates;
  alert: SloAlertLevel;
}

export interface TimedMetric {
  value: number | null;
  sample_count: number;
}

export interface ReliabilitySummary {
  range: ReliabilityRange;
  from: string;
  to: string;
  incidents_opened: number;
  incidents_resolved: number;
  mttr_seconds: TimedMetric;
  time_to_detect_seconds: TimedMetric;
  incidents_per_service: Array<{ service_slug: string; count: number }>;
  recurring_fingerprints: Array<{
    fingerprint: string;
    count: number;
    last_seen_at: string;
  }>;
  availability_per_service: Array<{
    service_slug: string;
    good: number;
    total: number;
    availability: number | null;
  }>;
}

interface RawSloRow {
  id: string;
  project_id: string;
  service_slug: string;
  name: string;
  indicator: SloIndicator;
  objective: string | number;
  latency_threshold_ms: number | null;
  window_hours: number;
  created_by: string | null;
  created_at: string | Date;
}

interface SloCountsRow {
  total: number | string;
  good: number | string;
  total_1h: number | string;
  good_1h: number | string;
  total_6h: number | string;
  good_6h: number | string;
  total_24h: number | string;
  good_24h: number | string;
}

function formatSlo(row: RawSloRow): SloRecord {
  return {
    id: row.id,
    project_id: row.project_id,
    service_slug: row.service_slug,
    name: row.name,
    indicator: row.indicator,
    objective: Number(row.objective),
    latency_threshold_ms:
      row.latency_threshold_ms === null || row.latency_threshold_ms === undefined
        ? null
        : Number(row.latency_threshold_ms),
    window_hours: Number(row.window_hours),
    created_by: row.created_by ?? null,
    created_at: new Date(row.created_at).toISOString(),
  };
}

function assertUuid(id: string, label: string): void {
  if (!UUID_RE.test(id)) {
    throw new ApiException(
      HttpStatus.BAD_REQUEST,
      'VALIDATION_ERROR',
      `Invalid ${label}`,
    );
  }
}

function isPgUniqueViolation(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: string }).code === '23505'
  );
}

@Injectable()
export class SlosService {
  constructor(
    private readonly db: DatabaseService,
    private readonly auditService: AuditService,
  ) {}

  async listSlos(projectId: string): Promise<{ items: SloRecord[] }> {
    const res = await this.db.query<RawSloRow>(
      `SELECT id, project_id, service_slug, name, indicator, objective,
              latency_threshold_ms, window_hours, created_by, created_at
       FROM platform.slos
       WHERE project_id = $1
       ORDER BY created_at ASC, name ASC`,
      [projectId],
    );
    return { items: res.rows.map(formatSlo) };
  }

  async createSlo(
    projectId: string,
    workspaceId: string,
    actorId: string,
    body: {
      service_slug?: unknown;
      name?: unknown;
      indicator?: unknown;
      objective?: unknown;
      latency_threshold_ms?: unknown;
      window_hours?: unknown;
    },
  ): Promise<SloRecord> {
    const serviceSlug =
      typeof body.service_slug === 'string' ? body.service_slug.trim() : '';
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const indicator = body.indicator;
    const objective = body.objective;
    const windowHours =
      body.window_hours === undefined ? 168 : body.window_hours;

    if (!serviceSlug || !name) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'service_slug and name are required',
      );
    }
    if (indicator !== 'availability' && indicator !== 'latency') {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'indicator must be availability or latency',
      );
    }
    if (
      typeof objective !== 'number' ||
      !Number.isFinite(objective) ||
      objective <= 0 ||
      objective >= 1
    ) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'objective must be a number strictly between 0 and 1',
      );
    }
    if (
      typeof windowHours !== 'number' ||
      !Number.isInteger(windowHours) ||
      windowHours < 1 ||
      windowHours > 720
    ) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'window_hours must be an integer between 1 and 720',
      );
    }

    let latencyThresholdMs: number | null = null;
    if (indicator === 'latency') {
      if (
        typeof body.latency_threshold_ms !== 'number' ||
        !Number.isInteger(body.latency_threshold_ms) ||
        body.latency_threshold_ms <= 0
      ) {
        throw new ApiException(
          HttpStatus.BAD_REQUEST,
          'VALIDATION_ERROR',
          'latency_threshold_ms must be a positive integer for latency SLOs',
        );
      }
      latencyThresholdMs = body.latency_threshold_ms;
    } else if (body.latency_threshold_ms !== undefined && body.latency_threshold_ms !== null) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'latency_threshold_ms is only valid for latency SLOs',
      );
    }

    try {
      const res = await this.db.query<RawSloRow>(
        `INSERT INTO platform.slos
           (project_id, service_slug, name, indicator, objective, latency_threshold_ms, window_hours, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id, project_id, service_slug, name, indicator, objective,
                   latency_threshold_ms, window_hours, created_by, created_at`,
        [
          projectId,
          serviceSlug,
          name,
          indicator,
          objective,
          latencyThresholdMs,
          windowHours,
          actorId,
        ],
      );
      const created = formatSlo(res.rows[0]!);
      await this.auditService.recordEvent({
        workspaceId,
        projectId,
        actorId,
        actorType: 'user',
        action: 'slo.created',
        resourceType: 'slo',
        resourceId: created.id,
        metadata: {
          name: created.name,
          service_slug: created.service_slug,
          indicator: created.indicator,
          objective: created.objective,
        },
      });
      return created;
    } catch (err) {
      if (isPgUniqueViolation(err)) {
        throw new ApiException(
          HttpStatus.CONFLICT,
          'CONFLICT',
          `An SLO named "${name}" already exists in this project`,
        );
      }
      throw err;
    }
  }

  async deleteSlo(
    projectId: string,
    workspaceId: string,
    actorId: string,
    sloId: string,
  ): Promise<{ deleted: true; id: string }> {
    assertUuid(sloId, 'SLO identifier');
    const res = await this.db.query<{ id: string; name: string }>(
      `DELETE FROM platform.slos
       WHERE id = $1 AND project_id = $2
       RETURNING id, name`,
      [sloId, projectId],
    );
    const deleted = res.rows[0];
    if (!deleted) {
      throw new ApiException(
        HttpStatus.NOT_FOUND,
        'NOT_FOUND',
        'SLO not found',
      );
    }
    await this.auditService.recordEvent({
      workspaceId,
      projectId,
      actorId,
      actorType: 'user',
      action: 'slo.deleted',
      resourceType: 'slo',
      resourceId: deleted.id,
      metadata: { name: deleted.name },
    });
    return { deleted: true, id: deleted.id };
  }

  async getReport(
    projectId: string,
    now = new Date(),
  ): Promise<{ items: SloReportItem[] }> {
    const { items: slos } = await this.listSlos(projectId);
    if (slos.length === 0) {
      return { items: [] };
    }

    const toIso = now.toISOString();
    const from1h = new Date(now.getTime() - 3_600_000).toISOString();
    const from6h = new Date(now.getTime() - 6 * 3_600_000).toISOString();
    const from24h = new Date(now.getTime() - 24 * 3_600_000).toISOString();

    const report: SloReportItem[] = [];
    for (const slo of slos) {
      const windowFromMs = now.getTime() - slo.window_hours * 3_600_000;
      const fromWindow = new Date(windowFromMs).toISOString();
      const scanFrom = new Date(
        Math.min(windowFromMs, now.getTime() - 24 * 3_600_000),
      ).toISOString();

      const isLatency = slo.indicator === 'latency';
      const goodExpr = isLatency
        ? 'status < 500 AND duration_ms <= $9::float8'
        : 'status < 500';
      const params: unknown[] = [
        projectId,
        scanFrom,
        toIso,
        fromWindow,
        from1h,
        from6h,
        from24h,
        slo.service_slug,
      ];
      if (isLatency) {
        params.push(slo.latency_threshold_ms);
      }

      const res = await this.db.query<SloCountsRow>(
        `WITH ${REQUESTS_CTE}
         SELECT
           count(*) FILTER (WHERE t >= $4::timestamptz)::int AS total,
           count(*) FILTER (WHERE t >= $4::timestamptz AND ${goodExpr})::int AS good,
           count(*) FILTER (WHERE t >= $5::timestamptz)::int AS total_1h,
           count(*) FILTER (WHERE t >= $5::timestamptz AND ${goodExpr})::int AS good_1h,
           count(*) FILTER (WHERE t >= $6::timestamptz)::int AS total_6h,
           count(*) FILTER (WHERE t >= $6::timestamptz AND ${goodExpr})::int AS good_6h,
           count(*) FILTER (WHERE t >= $7::timestamptz)::int AS total_24h,
           count(*) FILTER (WHERE t >= $7::timestamptz AND ${goodExpr})::int AS good_24h
         FROM requests
         WHERE service_slug = $8`,
        params,
      );

      const row = res.rows[0];
      const total = Number(row?.total ?? 0);
      const good = Number(row?.good ?? 0);
      const sli = computeSli(good, total);
      const burnRate: BurnRates = {
        '1h': computeBurnRate(
          computeSli(Number(row?.good_1h ?? 0), Number(row?.total_1h ?? 0)),
          slo.objective,
        ),
        '6h': computeBurnRate(
          computeSli(Number(row?.good_6h ?? 0), Number(row?.total_6h ?? 0)),
          slo.objective,
        ),
        '24h': computeBurnRate(
          computeSli(Number(row?.good_24h ?? 0), Number(row?.total_24h ?? 0)),
          slo.objective,
        ),
      };

      report.push({
        slo,
        good,
        total,
        sli,
        objective: slo.objective,
        error_budget_remaining: computeErrorBudgetRemaining(sli, slo.objective),
        burn_rate: burnRate,
        alert: classifySloAlert(total, burnRate),
      });
    }

    return { items: report };
  }

  async getReliabilitySummary(
    projectId: string,
    rangeRaw?: string,
    now = new Date(),
  ): Promise<ReliabilitySummary> {
    const range = (rangeRaw ?? '24h') as ReliabilityRange;
    if (!Object.prototype.hasOwnProperty.call(RELIABILITY_RANGES, range)) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        `range must be one of ${Object.keys(RELIABILITY_RANGES).join(', ')}`,
      );
    }

    const toIso = now.toISOString();
    const fromIso = new Date(
      now.getTime() - RELIABILITY_RANGES[range] * 1000,
    ).toISOString();
    const windowParams = [projectId, fromIso, toIso];

    const [openedRes, resolvedRes, ttdRes, perServiceRes, recurringRes, availRes] =
      await Promise.all([
        this.db.query<{ count: number | string }>(
          `SELECT count(*)::int AS count
           FROM platform.incidents
           WHERE project_id = $1
             AND opened_at >= $2::timestamptz AND opened_at < $3::timestamptz`,
          windowParams,
        ),
        this.db.query<{
          count: number | string;
          avg_seconds: number | string | null;
          sample_count: number | string;
        }>(
          `SELECT count(*)::int AS count,
                  avg(EXTRACT(EPOCH FROM (resolved_at - opened_at)))
                    FILTER (WHERE resolved_at >= opened_at) AS avg_seconds,
                  count(*) FILTER (WHERE resolved_at >= opened_at)::int AS sample_count
           FROM platform.incidents
           WHERE project_id = $1
             AND resolved_at IS NOT NULL
             AND resolved_at >= $2::timestamptz AND resolved_at < $3::timestamptz`,
          windowParams,
        ),
        this.db.query<{
          avg_seconds: number | string | null;
          sample_count: number | string;
        }>(
          `SELECT avg(detect_seconds) AS avg_seconds,
                  count(*)::int AS sample_count
           FROM (
             SELECT i.id,
                    EXTRACT(EPOCH FROM (i.opened_at - min(dw.window_start))) AS detect_seconds
             FROM platform.incidents i
             JOIN platform.incident_alerts ia
               ON ia.incident_id = i.id AND ia.project_id = i.project_id
             JOIN platform.alerts a
               ON a.id = ia.alert_id AND a.project_id = i.project_id
             JOIN platform.detector_windows dw
               ON dw.id = a.detector_window_id AND dw.project_id = i.project_id
             WHERE i.project_id = $1
               AND i.opened_at >= $2::timestamptz AND i.opened_at < $3::timestamptz
             GROUP BY i.id, i.opened_at
             HAVING i.opened_at >= min(dw.window_start)
           ) d`,
          windowParams,
        ),
        this.db.query<{ service_slug: string; count: number | string }>(
          `SELECT svc AS service_slug, count(*)::int AS count
           FROM platform.incidents, unnest(affected_services) AS svc
           WHERE project_id = $1
             AND opened_at >= $2::timestamptz AND opened_at < $3::timestamptz
           GROUP BY svc
           ORDER BY count DESC, svc ASC`,
          windowParams,
        ),
        this.db.query<{
          fingerprint: string;
          count: number | string;
          last_seen_at: string | Date;
        }>(
          `SELECT fingerprint, count(*)::int AS count, max(last_seen_at) AS last_seen_at
           FROM platform.incidents
           WHERE project_id = $1
             AND opened_at >= $2::timestamptz AND opened_at < $3::timestamptz
           GROUP BY fingerprint
           HAVING count(*) > 1
           ORDER BY count DESC, max(last_seen_at) DESC`,
          windowParams,
        ),
        this.db.query<{
          service_slug: string;
          total: number | string;
          good: number | string;
        }>(
          `WITH ${REQUESTS_CTE}
           SELECT service_slug,
                  count(*)::int AS total,
                  count(*) FILTER (WHERE status < 500)::int AS good
           FROM requests
           GROUP BY service_slug
           ORDER BY service_slug ASC`,
          windowParams,
        ),
      ]);

    const resolvedRow = resolvedRes.rows[0];
    const ttdRow = ttdRes.rows[0];

    return {
      range,
      from: fromIso,
      to: toIso,
      incidents_opened: Number(openedRes.rows[0]?.count ?? 0),
      incidents_resolved: Number(resolvedRow?.count ?? 0),
      mttr_seconds: {
        value:
          resolvedRow?.avg_seconds === null ||
          resolvedRow?.avg_seconds === undefined
            ? null
            : Math.round(Number(resolvedRow.avg_seconds) * 10) / 10,
        sample_count: Number(resolvedRow?.sample_count ?? 0),
      },
      time_to_detect_seconds: {
        value:
          ttdRow?.avg_seconds === null || ttdRow?.avg_seconds === undefined
            ? null
            : Math.round(Number(ttdRow.avg_seconds) * 10) / 10,
        sample_count: Number(ttdRow?.sample_count ?? 0),
      },
      incidents_per_service: perServiceRes.rows.map((r) => ({
        service_slug: r.service_slug,
        count: Number(r.count),
      })),
      recurring_fingerprints: recurringRes.rows.map((r) => ({
        fingerprint: r.fingerprint,
        count: Number(r.count),
        last_seen_at: new Date(r.last_seen_at).toISOString(),
      })),
      availability_per_service: availRes.rows.map((r) => {
        const total = Number(r.total);
        const good = Number(r.good);
        return {
          service_slug: r.service_slug,
          good,
          total,
          availability: computeSli(good, total),
        };
      }),
    };
  }
}
