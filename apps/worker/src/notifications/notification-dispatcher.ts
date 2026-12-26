import * as http from 'node:http';
import * as https from 'node:https';
import type { DbClient, DbPool } from '../outbox/types';
import {
  parseAllowedHosts,
  validateNotificationUrl,
} from './url-validator';

export type NotificationEvent =
  | 'incident.opened'
  | 'incident.recovery_observed'
  | 'investigation.completed';

export const DEFAULT_MAX_ATTEMPTS = 5;
export const DEFAULT_BASE_DELAY_MS = 1_000;
export const DEFAULT_MAX_DELAY_MS = 60_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 5_000;

export interface NotificationPayload {
  event: NotificationEvent;
  incident: {
    id: string;
    title: string;
    severity: string;
    state: string;
    affected_services: string[];
    opened_at: string;
  };
  link: string;
}

export interface HttpDeliveryResult {
  statusCode: number;
}

export type NotificationSender = (
  url: URL,
  payload: NotificationPayload,
  timeoutMs: number,
) => Promise<HttpDeliveryResult>;

export interface NotificationDispatcherOptions {
  db: DbPool;
  batchSize?: number;
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  timeoutMs?: number;
  appBaseUrl?: string;
  allowedHosts?: string[];
  sender?: NotificationSender;
  now?: () => number;
}

export interface DispatchOnceResult {
  delivered: number;
  retried: number;
  failed: number;
}

interface PendingDeliveryRow {
  [column: string]: unknown;
  id: string;
  project_id: string;
  channel_id: string;
  channel_url: string;
  incident_id: string;
  event: NotificationEvent;
  attempts: number | string;
  incident_title: string;
  incident_severity: string;
  incident_state: string;
  incident_affected_services: string[];
  incident_opened_at: string | Date;
}

const SEVERITY_RANK_SQL = (col: string) =>
  `CASE ${col} WHEN 'low' THEN 1 WHEN 'medium' THEN 2 WHEN 'high' THEN 3 WHEN 'critical' THEN 4 ELSE 5 END`;

export function computeNotificationBackoffMs(
  attempt: number,
  baseDelayMs = DEFAULT_BASE_DELAY_MS,
  maxDelayMs = DEFAULT_MAX_DELAY_MS,
): number {
  const exponent = Math.max(0, attempt - 1);
  return Math.min(baseDelayMs * Math.pow(2, exponent), maxDelayMs);
}

export function defaultHttpSender(
  url: URL,
  payload: NotificationPayload,
  timeoutMs: number,
): Promise<HttpDeliveryResult> {
  const body = JSON.stringify(payload);
  const transport = url.protocol === 'https:' ? https : http;

  return new Promise<HttpDeliveryResult>((resolve, reject) => {
    const req = transport.request(
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          'User-Agent': 'IncidentIQ-Notifier/1.0',
        },
        timeout: timeoutMs,
      },
      (res) => {
        res.resume();
        resolve({ statusCode: res.statusCode ?? 0 });
      },
    );

    req.on('timeout', () => {
      req.destroy(new Error(`Notification request timed out after ${timeoutMs}ms`));
    });
    req.on('error', (err) => {
      reject(err);
    });

    req.write(body);
    req.end();
  });
}

export class NotificationDispatcher {
  private readonly db: DbPool;
  private readonly batchSize: number;
  private readonly maxAttempts: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly timeoutMs: number;
  private readonly appBaseUrl: string;
  private readonly allowedHosts: string[] | undefined;
  private readonly sender: NotificationSender;
  private readonly now: () => number;

  constructor(options: NotificationDispatcherOptions) {
    this.db = options.db;
    this.batchSize = options.batchSize ?? 10;
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
    this.maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.appBaseUrl = (
      options.appBaseUrl ??
      process.env.WEB_BASE_URL ??
      process.env.APP_BASE_URL ??
      'http://localhost:3000'
    ).replace(/\/+$/, '');
    this.allowedHosts = options.allowedHosts;
    this.sender = options.sender ?? defaultHttpSender;
    this.now = options.now ?? (() => Date.now());
  }

  async enqueueForEvent(input: {
    projectId: string;
    incidentId: string;
    event: NotificationEvent;
  }): Promise<{ enqueued: number }> {
    const res = await this.db.query<{ id: string }>(
      `INSERT INTO platform.notification_deliveries
         (project_id, channel_id, incident_id, event, state)
       SELECT c.project_id, c.id, i.id, $3, 'pending'
       FROM platform.notification_channels c
       JOIN platform.incidents i
         ON i.project_id = c.project_id
       WHERE c.project_id = $1
         AND i.id = $2
         AND c.enabled = true
         AND ${SEVERITY_RANK_SQL('c.min_severity')} <= ${SEVERITY_RANK_SQL('i.severity')}
       ON CONFLICT (channel_id, incident_id, event) DO NOTHING
       RETURNING id`,
      [input.projectId, input.incidentId, input.event],
    );
    return { enqueued: res.rows.length };
  }

  async enqueuePending(): Promise<{ enqueued: number }> {
    const projectsRes = await this.db.query<{ id: string }>(
      `SELECT id FROM platform.projects`,
    );
    let enqueued = 0;

    for (const project of projectsRes.rows) {
      const openedRes = await this.db.query<{ id: string }>(
        `INSERT INTO platform.notification_deliveries
           (project_id, channel_id, incident_id, event, state)
         SELECT c.project_id, c.id, i.id, 'incident.opened', 'pending'
         FROM platform.incidents i
         JOIN platform.notification_channels c
           ON c.project_id = i.project_id
          AND c.enabled = true
          AND ${SEVERITY_RANK_SQL('c.min_severity')} <= ${SEVERITY_RANK_SQL('i.severity')}
         WHERE i.project_id = $1
           AND i.opened_at >= now() - interval '1 hour'
         ON CONFLICT (channel_id, incident_id, event) DO NOTHING
         RETURNING id`,
        [project.id],
      );
      enqueued += openedRes.rows.length;

      const invRes = await this.db.query<{ id: string }>(
        `INSERT INTO platform.notification_deliveries
           (project_id, channel_id, incident_id, event, state)
         SELECT DISTINCT c.project_id, c.id, i.id, 'investigation.completed', 'pending'
         FROM platform.investigations inv
         JOIN platform.incidents i
           ON i.id = inv.incident_id AND i.project_id = inv.project_id
         JOIN platform.notification_channels c
           ON c.project_id = inv.project_id
          AND c.enabled = true
          AND ${SEVERITY_RANK_SQL('c.min_severity')} <= ${SEVERITY_RANK_SQL('i.severity')}
         WHERE inv.project_id = $1
           AND inv.finished_at IS NOT NULL
           AND inv.finished_at >= now() - interval '1 hour'
           AND inv.state IN ('SUCCEEDED', 'PARTIAL', 'FAILED', 'CANCELLED')
         ON CONFLICT (channel_id, incident_id, event) DO NOTHING
         RETURNING id`,
        [project.id],
      );
      enqueued += invRes.rows.length;

      const recoveredRes = await this.db.query<{ id: string }>(
        `INSERT INTO platform.notification_deliveries
           (project_id, channel_id, incident_id, event, state)
         SELECT DISTINCT c.project_id, c.id, i.id, 'incident.recovery_observed', 'pending'
         FROM platform.audit_events e
         JOIN platform.incidents i
           ON i.id::text = e.resource_id::text AND i.project_id = e.project_id
         JOIN platform.notification_channels c
           ON c.project_id = e.project_id
          AND c.enabled = true
          AND ${SEVERITY_RANK_SQL('c.min_severity')} <= ${SEVERITY_RANK_SQL('i.severity')}
         WHERE e.project_id = $1
           AND e.action = 'incident.recovery_observed'
           AND e.created_at >= now() - interval '1 hour'
         ON CONFLICT (channel_id, incident_id, event) DO NOTHING
         RETURNING id`,
        [project.id],
      );
      enqueued += recoveredRes.rows.length;
    }

    return { enqueued };
  }

  async dispatchOnce(): Promise<DispatchOnceResult> {
    let client: DbClient | undefined;
    let delivered = 0;
    let retried = 0;
    let failed = 0;

    try {
      client = await this.db.connect();
      await client.query('BEGIN');

      const res = await client.query<PendingDeliveryRow>(
        `SELECT d.id, d.project_id, d.channel_id, c.url AS channel_url,
                d.incident_id, d.event, d.attempts,
                i.title AS incident_title, i.severity AS incident_severity,
                i.state AS incident_state, i.affected_services AS incident_affected_services,
                i.opened_at AS incident_opened_at
         FROM platform.notification_deliveries d
         JOIN platform.notification_channels c
           ON c.id = d.channel_id AND c.project_id = d.project_id
         JOIN platform.incidents i
           ON i.id = d.incident_id AND i.project_id = d.project_id
         WHERE d.state = 'pending'
           AND d.next_attempt_at <= now()
           AND d.attempts < $1
         ORDER BY d.next_attempt_at ASC, d.created_at ASC
         LIMIT $2
         FOR UPDATE OF d SKIP LOCKED`,
        [this.maxAttempts, this.batchSize],
      );

      const allowedHosts = this.allowedHosts ?? parseAllowedHosts();

      for (const row of res.rows) {
        const nextAttempts = Number(row.attempts) + 1;
        const urlCheck = validateNotificationUrl(row.channel_url, allowedHosts);

        if (!urlCheck.valid || !urlCheck.url) {
          await client.query(
            `UPDATE platform.notification_deliveries
             SET state = 'failed', attempts = $1, response_code = NULL
             WHERE id = $2 AND project_id = $3`,
            [nextAttempts, row.id, row.project_id],
          );
          failed += 1;
          continue;
        }

        const payload: NotificationPayload = {
          event: row.event,
          incident: {
            id: row.incident_id,
            title: row.incident_title,
            severity: row.incident_severity,
            state: row.incident_state,
            affected_services: Array.isArray(row.incident_affected_services)
              ? row.incident_affected_services
              : [],
            opened_at: new Date(row.incident_opened_at).toISOString(),
          },
          link: `${this.appBaseUrl}/incidents/${row.incident_id}`,
        };

        let statusCode: number | null = null;
        let succeeded = false;

        try {
          const result = await this.sender(urlCheck.url, payload, this.timeoutMs);
          statusCode = result.statusCode;
          // 3xx redirects are never followed and count as delivery failure.
          succeeded = statusCode >= 200 && statusCode < 300;
        } catch {
          succeeded = false;
        }

        if (succeeded) {
          await client.query(
            `UPDATE platform.notification_deliveries
             SET state = 'delivered', attempts = $1, response_code = $2, delivered_at = now()
             WHERE id = $3 AND project_id = $4`,
            [nextAttempts, statusCode, row.id, row.project_id],
          );
          delivered += 1;
        } else if (nextAttempts >= this.maxAttempts) {
          await client.query(
            `UPDATE platform.notification_deliveries
             SET state = 'failed', attempts = $1, response_code = $2
             WHERE id = $3 AND project_id = $4`,
            [nextAttempts, statusCode, row.id, row.project_id],
          );
          failed += 1;
        } else {
          const delayMs = computeNotificationBackoffMs(
            nextAttempts,
            this.baseDelayMs,
            this.maxDelayMs,
          );
          const nextAttemptAt = new Date(this.now() + delayMs).toISOString();
          await client.query(
            `UPDATE platform.notification_deliveries
             SET state = 'pending', attempts = $1, response_code = $2, next_attempt_at = $3::timestamptz
             WHERE id = $4 AND project_id = $5`,
            [nextAttempts, statusCode, nextAttemptAt, row.id, row.project_id],
          );
          retried += 1;
        }
      }

      await client.query('COMMIT');
      return { delivered, retried, failed };
    } catch (err) {
      if (client) {
        await client.query('ROLLBACK').catch(() => undefined);
      }
      throw err;
    } finally {
      client?.release?.();
    }
  }
}
