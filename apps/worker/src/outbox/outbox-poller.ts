import type {
  DbClient,
  DbPool,
  QueueDispatcher,
  QueueEventEnvelope,
} from './types';

export const DEFAULT_OUTBOX_MAX_ATTEMPTS = 5;
export const DEFAULT_OUTBOX_BASE_DELAY_MS = 1000;
export const DEFAULT_OUTBOX_MAX_DELAY_MS = 60_000;

interface OutboxRow {
  [column: string]: unknown;
  id: string;
  event_type: string;
  project_id: string | null;
  correlation_id: string | null;
  payload: QueueEventEnvelope;
  attempts: number;
}

export interface OutboxPollerOptions {
  db: DbPool;
  dispatcher: QueueDispatcher;
  batchSize?: number;
  pollIntervalMs?: number;
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
}

export interface PollOnceResult {
  dispatched: number;
  retried: number;
  deadLettered: number;
}

export function computeExponentialBackoffMs(
  attempt: number,
  baseDelayMs = DEFAULT_OUTBOX_BASE_DELAY_MS,
  maxDelayMs = DEFAULT_OUTBOX_MAX_DELAY_MS,
): number {
  const exponent = Math.max(0, attempt - 1);
  return Math.min(baseDelayMs * Math.pow(2, exponent), maxDelayMs);
}

export function resolveQueueName(eventType: string): string {
  if (eventType.startsWith('telemetry.')) return 'telemetry';
  if (eventType.startsWith('detector.') || eventType.startsWith('incident.')) {
    return 'detection';
  }
  if (eventType.startsWith('knowledge.')) return 'knowledge';
  if (eventType.startsWith('investigation.')) return 'investigation';
  return 'default';
}

export function buildDeterministicOutboxJobId(
  eventType: string,
  outboxId: string,
  envelope?: Partial<QueueEventEnvelope>,
): string {
  const project = envelope?.project_id ?? 'global';
  const correlation = envelope?.correlation_id ?? outboxId;
  return `${eventType}__${project}__${correlation}__${outboxId}`;
}

export class OutboxPoller {
  private readonly db: DbPool;
  private readonly dispatcher: QueueDispatcher;
  private readonly batchSize: number;
  private readonly pollIntervalMs: number;
  private readonly maxAttempts: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private polling = false;

  constructor(options: OutboxPollerOptions) {
    this.db = options.db;
    this.dispatcher = options.dispatcher;
    this.batchSize = options.batchSize ?? 50;
    this.pollIntervalMs = options.pollIntervalMs ?? 1000;
    this.maxAttempts = options.maxAttempts ?? DEFAULT_OUTBOX_MAX_ATTEMPTS;
    this.baseDelayMs = options.baseDelayMs ?? DEFAULT_OUTBOX_BASE_DELAY_MS;
    this.maxDelayMs = options.maxDelayMs ?? DEFAULT_OUTBOX_MAX_DELAY_MS;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.pollOnce();
    }, this.pollIntervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async pollOnce(): Promise<PollOnceResult> {
    if (this.polling) {
      return { dispatched: 0, retried: 0, deadLettered: 0 };
    }
    this.polling = true;

    let client: DbClient | undefined;
    let dispatched = 0;
    let retried = 0;
    let deadLettered = 0;

    try {
      client = await this.db.connect();
      await client.query('BEGIN');

      const res = await client.query<OutboxRow>(
        `SELECT id, event_type, project_id, correlation_id, payload, attempts
         FROM platform.outbox
         WHERE state = 'pending' AND next_attempt_at <= now()
         ORDER BY created_at ASC
         LIMIT $1
         FOR UPDATE SKIP LOCKED`,
        [this.batchSize],
      );

      for (const row of res.rows) {
        const queueName = resolveQueueName(row.event_type);
        const jobId = buildDeterministicOutboxJobId(
          row.event_type,
          row.id,
          row.payload,
        );

        try {
          await this.dispatcher.enqueue(queueName, row.event_type, row.payload, {
            jobId,
            attempts: this.maxAttempts,
            backoff: {
              type: 'exponential',
              delay: this.baseDelayMs,
            },
            removeOnComplete: 1000,
            removeOnFail: false,
          });

          await client.query(
            `UPDATE platform.outbox
             SET state = 'dispatched', dispatched_at = now()
             WHERE id = $1`,
            [row.id],
          );
          dispatched++;
        } catch (err) {
          const nextAttempts = row.attempts + 1;
          const failureReason =
            err instanceof Error ? err.message : String(err);

          if (nextAttempts >= this.maxAttempts) {
            await client.query(
              `UPDATE platform.outbox
               SET state = 'failed', attempts = $1
               WHERE id = $2`,
              [nextAttempts, row.id],
            );

            await client.query(
              `INSERT INTO platform.dead_letters
                 (project_id, queue_name, job_id, correlation_id, payload, failure_reason, attempts, replay_eligible)
               VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, true)`,
              [
                row.project_id,
                queueName,
                jobId,
                row.correlation_id,
                JSON.stringify(row.payload),
                failureReason.slice(0, 1024),
                nextAttempts,
              ],
            );
            deadLettered++;
          } else {
            const delayMs = computeExponentialBackoffMs(
              nextAttempts,
              this.baseDelayMs,
              this.maxDelayMs,
            );
            await client.query(
              `UPDATE platform.outbox
               SET attempts = $1,
                   next_attempt_at = now() + ($2 || ' milliseconds')::interval
               WHERE id = $3`,
              [nextAttempts, String(delayMs), row.id],
            );
            retried++;
          }
        }
      }

      await client.query('COMMIT');
      return { dispatched, retried, deadLettered };
    } catch (err) {
      if (client) {
        try {
          await client.query('ROLLBACK');
        } catch {
          // Ignore rollback failure
        }
      }
      throw err;
    } finally {
      client?.release?.();
      this.polling = false;
    }
  }
}
