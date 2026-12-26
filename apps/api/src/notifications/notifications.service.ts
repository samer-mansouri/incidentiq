import { HttpStatus, Injectable } from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { ApiException } from '../common/api-exception';
import { DatabaseService } from '../database/database.service';
import {
  maskWebhookUrl,
  type NotificationSeverity,
  validateNotificationUrl,
} from './url-validator';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const VALID_SEVERITIES = new Set<string>(['low', 'medium', 'high', 'critical']);

export interface NotificationChannelRecord {
  id: string;
  project_id: string;
  name: string;
  url: string;
  min_severity: NotificationSeverity;
  enabled: boolean;
  created_by: string | null;
  created_at: string;
}

export interface NotificationDeliveryRecord {
  id: string;
  project_id: string;
  channel_id: string;
  channel_name: string;
  channel_url: string;
  incident_id: string;
  event: string;
  state: 'pending' | 'delivered' | 'failed';
  attempts: number;
  next_attempt_at: string;
  response_code: number | null;
  created_at: string;
  delivered_at: string | null;
}

interface RawChannelRow {
  id: string;
  project_id: string;
  name: string;
  url: string;
  min_severity: NotificationSeverity;
  enabled: boolean;
  created_by: string | null;
  created_at: string | Date;
}

interface RawDeliveryRow {
  id: string;
  project_id: string;
  channel_id: string;
  channel_name: string;
  channel_url: string;
  incident_id: string;
  event: string;
  state: 'pending' | 'delivered' | 'failed';
  attempts: number | string;
  next_attempt_at: string | Date;
  response_code: number | null;
  created_at: string | Date;
  delivered_at: string | Date | null;
}

function formatChannel(row: RawChannelRow): NotificationChannelRecord {
  return {
    id: row.id,
    project_id: row.project_id,
    name: row.name,
    url: maskWebhookUrl(row.url),
    min_severity: row.min_severity,
    enabled: Boolean(row.enabled),
    created_by: row.created_by ?? null,
    created_at: new Date(row.created_at).toISOString(),
  };
}

function formatDelivery(row: RawDeliveryRow): NotificationDeliveryRecord {
  return {
    id: row.id,
    project_id: row.project_id,
    channel_id: row.channel_id,
    channel_name: row.channel_name,
    channel_url: maskWebhookUrl(row.channel_url),
    incident_id: row.incident_id,
    event: row.event,
    state: row.state,
    attempts: Number(row.attempts),
    next_attempt_at: new Date(row.next_attempt_at).toISOString(),
    response_code:
      row.response_code === null || row.response_code === undefined
        ? null
        : Number(row.response_code),
    created_at: new Date(row.created_at).toISOString(),
    delivered_at: row.delivered_at
      ? new Date(row.delivered_at).toISOString()
      : null,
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
export class NotificationsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly auditService: AuditService,
  ) {}

  async listChannels(
    projectId: string,
  ): Promise<{ items: NotificationChannelRecord[] }> {
    const res = await this.db.query<RawChannelRow>(
      `SELECT id, project_id, name, url, min_severity, enabled, created_by, created_at
       FROM platform.notification_channels
       WHERE project_id = $1
       ORDER BY created_at ASC, name ASC`,
      [projectId],
    );
    return { items: res.rows.map(formatChannel) };
  }

  async createChannel(
    projectId: string,
    workspaceId: string,
    actorId: string,
    body: {
      name?: unknown;
      url?: unknown;
      min_severity?: unknown;
      enabled?: unknown;
    },
  ): Promise<NotificationChannelRecord> {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'name is required',
      );
    }

    const urlCheck = validateNotificationUrl(body.url);
    if (!urlCheck.valid || !urlCheck.url) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'INVALID_NOTIFICATION_URL',
        urlCheck.reason ?? 'Notification URL is not allowed',
      );
    }

    const minSeverity =
      body.min_severity === undefined ? 'high' : body.min_severity;
    if (typeof minSeverity !== 'string' || !VALID_SEVERITIES.has(minSeverity)) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'min_severity must be one of low, medium, high, critical',
      );
    }

    const enabled = body.enabled === undefined ? true : body.enabled;
    if (typeof enabled !== 'boolean') {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'enabled must be a boolean',
      );
    }

    const normalizedUrl = urlCheck.url.toString();

    try {
      const res = await this.db.query<RawChannelRow>(
        `INSERT INTO platform.notification_channels
           (project_id, name, url, min_severity, enabled, created_by)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, project_id, name, url, min_severity, enabled, created_by, created_at`,
        [projectId, name, normalizedUrl, minSeverity, enabled, actorId],
      );
      const created = formatChannel(res.rows[0]!);
      await this.auditService.recordEvent({
        workspaceId,
        projectId,
        actorId,
        actorType: 'user',
        action: 'notification_channel.created',
        resourceType: 'notification_channel',
        resourceId: created.id,
        metadata: {
          name: created.name,
          url: created.url,
          min_severity: created.min_severity,
          enabled: created.enabled,
        },
      });
      return created;
    } catch (err) {
      if (isPgUniqueViolation(err)) {
        throw new ApiException(
          HttpStatus.CONFLICT,
          'CONFLICT',
          `A notification channel named "${name}" already exists in this project`,
        );
      }
      throw err;
    }
  }

  async updateChannel(
    projectId: string,
    workspaceId: string,
    actorId: string,
    channelId: string,
    body: {
      name?: unknown;
      url?: unknown;
      min_severity?: unknown;
      enabled?: unknown;
    },
  ): Promise<NotificationChannelRecord> {
    assertUuid(channelId, 'notification channel identifier');

    const sets: string[] = [];
    const params: unknown[] = [];

    if (body.name !== undefined) {
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (!name) {
        throw new ApiException(
          HttpStatus.BAD_REQUEST,
          'VALIDATION_ERROR',
          'name must be a non-empty string',
        );
      }
      params.push(name);
      sets.push(`name = $${params.length}`);
    }

    if (body.url !== undefined) {
      const urlCheck = validateNotificationUrl(body.url);
      if (!urlCheck.valid || !urlCheck.url) {
        throw new ApiException(
          HttpStatus.BAD_REQUEST,
          'INVALID_NOTIFICATION_URL',
          urlCheck.reason ?? 'Notification URL is not allowed',
        );
      }
      params.push(urlCheck.url.toString());
      sets.push(`url = $${params.length}`);
    }

    if (body.min_severity !== undefined) {
      if (
        typeof body.min_severity !== 'string' ||
        !VALID_SEVERITIES.has(body.min_severity)
      ) {
        throw new ApiException(
          HttpStatus.BAD_REQUEST,
          'VALIDATION_ERROR',
          'min_severity must be one of low, medium, high, critical',
        );
      }
      params.push(body.min_severity);
      sets.push(`min_severity = $${params.length}`);
    }

    if (body.enabled !== undefined) {
      if (typeof body.enabled !== 'boolean') {
        throw new ApiException(
          HttpStatus.BAD_REQUEST,
          'VALIDATION_ERROR',
          'enabled must be a boolean',
        );
      }
      params.push(body.enabled);
      sets.push(`enabled = $${params.length}`);
    }

    if (sets.length === 0) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'At least one field (name, url, min_severity, enabled) is required',
      );
    }

    params.push(channelId, projectId);
    const idParam = params.length - 1;
    const projectParam = params.length;

    try {
      const res = await this.db.query<RawChannelRow>(
        `UPDATE platform.notification_channels
         SET ${sets.join(', ')}
         WHERE id = $${idParam} AND project_id = $${projectParam}
         RETURNING id, project_id, name, url, min_severity, enabled, created_by, created_at`,
        params,
      );
      const row = res.rows[0];
      if (!row) {
        throw new ApiException(
          HttpStatus.NOT_FOUND,
          'NOT_FOUND',
          'Notification channel not found',
        );
      }
      const updated = formatChannel(row);
      await this.auditService.recordEvent({
        workspaceId,
        projectId,
        actorId,
        actorType: 'user',
        action: 'notification_channel.updated',
        resourceType: 'notification_channel',
        resourceId: updated.id,
        metadata: {
          name: updated.name,
          url: updated.url,
          min_severity: updated.min_severity,
          enabled: updated.enabled,
        },
      });
      return updated;
    } catch (err) {
      if (err instanceof ApiException) {
        throw err;
      }
      if (isPgUniqueViolation(err)) {
        throw new ApiException(
          HttpStatus.CONFLICT,
          'CONFLICT',
          'A notification channel with that name already exists in this project',
        );
      }
      throw err;
    }
  }

  async deleteChannel(
    projectId: string,
    workspaceId: string,
    actorId: string,
    channelId: string,
  ): Promise<{ deleted: true; id: string }> {
    assertUuid(channelId, 'notification channel identifier');
    const res = await this.db.query<{ id: string; name: string }>(
      `DELETE FROM platform.notification_channels
       WHERE id = $1 AND project_id = $2
       RETURNING id, name`,
      [channelId, projectId],
    );
    const deleted = res.rows[0];
    if (!deleted) {
      throw new ApiException(
        HttpStatus.NOT_FOUND,
        'NOT_FOUND',
        'Notification channel not found',
      );
    }
    await this.auditService.recordEvent({
      workspaceId,
      projectId,
      actorId,
      actorType: 'user',
      action: 'notification_channel.deleted',
      resourceType: 'notification_channel',
      resourceId: deleted.id,
      metadata: { name: deleted.name },
    });
    return { deleted: true, id: deleted.id };
  }

  async listDeliveries(
    projectId: string,
    limitRaw?: number,
  ): Promise<{ items: NotificationDeliveryRecord[] }> {
    const limit =
      limitRaw && Number.isFinite(limitRaw)
        ? Math.min(Math.max(Math.trunc(limitRaw), 1), 200)
        : 50;
    const res = await this.db.query<RawDeliveryRow>(
      `SELECT d.id, d.project_id, d.channel_id, c.name AS channel_name, c.url AS channel_url,
              d.incident_id, d.event, d.state, d.attempts, d.next_attempt_at,
              d.response_code, d.created_at, d.delivered_at
       FROM platform.notification_deliveries d
       JOIN platform.notification_channels c
         ON c.id = d.channel_id AND c.project_id = d.project_id
       WHERE d.project_id = $1
       ORDER BY d.created_at DESC
       LIMIT $2`,
      [projectId, limit],
    );
    return { items: res.rows.map(formatDelivery) };
  }
}
