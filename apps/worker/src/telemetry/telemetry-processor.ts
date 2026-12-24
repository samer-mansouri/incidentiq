import { randomUUID } from 'node:crypto';
import type {
  DbPool,
  QueueDispatcher,
  QueueEventEnvelope,
} from '../outbox/types';

export const TELEMETRY_QUEUE_NAME = 'telemetry';
export const TELEMETRY_MAX_ATTEMPTS = 5;
export const TELEMETRY_RETRY_DELAY_MS = 1000;

export const TELEMETRY_RETRY_CONFIG = {
  attempts: TELEMETRY_MAX_ATTEMPTS,
  backoff: {
    type: 'exponential' as const,
    delay: TELEMETRY_RETRY_DELAY_MS,
  },
};

export interface DedupeStore {
  setNx(key: string, value: string, ttlSeconds: number): Promise<boolean>;
}

export interface TelemetryJob {
  id?: string;
  name: string;
  data: QueueEventEnvelope;
  attemptsMade: number;
  opts?: {
    attempts?: number;
  };
}

export interface TelemetryProcessResult {
  status: 'normalized' | 'indexed' | 'deduplicated';
  project_id: string;
  batch_id: string;
  linked_services?: number;
}

export function buildTelemetryJobId(
  eventType: 'telemetry.normalize' | 'telemetry.index',
  projectId: string,
  batchId: string,
): string {
  return `${eventType}__${projectId}__${batchId}`;
}

export class TelemetryProcessor {
  private readonly db: DbPool;
  private readonly dedupeStore?: DedupeStore;
  private readonly queue?: QueueDispatcher;
  private readonly maxAttempts: number;

  constructor(options: {
    db: DbPool;
    dedupeStore?: DedupeStore;
    queue?: QueueDispatcher;
    maxAttempts?: number;
  }) {
    this.db = options.db;
    this.dedupeStore = options.dedupeStore;
    this.queue = options.queue;
    this.maxAttempts = options.maxAttempts ?? TELEMETRY_MAX_ATTEMPTS;
  }

  async processJob(job: TelemetryJob): Promise<TelemetryProcessResult> {
    const envelope = job.data;
    if (!envelope || typeof envelope !== 'object') {
      throw new Error('Missing queue event envelope');
    }

    const projectId = envelope.project_id;
    const batchId =
      typeof envelope.payload?.batch_id === 'string'
        ? envelope.payload.batch_id
        : envelope.correlation_id;

    if (!projectId || !batchId) {
      throw new Error('Telemetry job missing project_id or batch_id');
    }

    if (envelope.event_type === 'telemetry.normalize') {
      return this.handleNormalize(envelope, projectId, batchId);
    }

    if (envelope.event_type === 'telemetry.index') {
      return this.handleIndex(projectId, batchId);
    }

    throw new Error(`Unsupported telemetry event_type: ${envelope.event_type}`);
  }

  private async handleNormalize(
    envelope: QueueEventEnvelope,
    projectId: string,
    batchId: string,
  ): Promise<TelemetryProcessResult> {
    if (this.dedupeStore) {
      const acquired = await this.dedupeStore.setNx(
        `telemetry:normalize:${projectId}:${batchId}`,
        '1',
        86400,
      );
      if (!acquired) {
        return {
          status: 'deduplicated',
          project_id: projectId,
          batch_id: batchId,
        };
      }
    }

    const linkedRes = await this.db.query<{ id: string }>(
      `UPDATE platform.telemetry_events te
       SET service_id = s.id
       FROM platform.services s
       WHERE te.project_id = $1
         AND te.batch_id = $2
         AND te.service_id IS NULL
         AND s.project_id = te.project_id
         AND s.slug = te.service_slug
         AND s.environment = te.environment
       RETURNING te.id`,
      [projectId, batchId],
    );

    if (this.queue) {
      const indexEnvelope: QueueEventEnvelope = {
        event_id: randomUUID(),
        event_type: 'telemetry.index',
        schema_version: 1,
        occurred_at: new Date().toISOString(),
        project_id: projectId,
        correlation_id: envelope.correlation_id,
        causation_id: envelope.event_id,
        producer: 'worker.telemetry',
        payload_ref: null,
        payload: {
          batch_id: batchId,
          event_ids: envelope.payload?.event_ids ?? [],
        },
      };

      await this.queue.enqueue(
        TELEMETRY_QUEUE_NAME,
        'telemetry.index',
        indexEnvelope,
        {
          jobId: buildTelemetryJobId('telemetry.index', projectId, batchId),
          ...TELEMETRY_RETRY_CONFIG,
          removeOnComplete: 1000,
          removeOnFail: false,
        },
      );
    }

    return {
      status: 'normalized',
      project_id: projectId,
      batch_id: batchId,
      linked_services: linkedRes.rows.length,
    };
  }

  private async handleIndex(
    projectId: string,
    batchId: string,
  ): Promise<TelemetryProcessResult> {
    if (this.dedupeStore) {
      const acquired = await this.dedupeStore.setNx(
        `telemetry:index:${projectId}:${batchId}`,
        '1',
        86400,
      );
      if (!acquired) {
        return {
          status: 'deduplicated',
          project_id: projectId,
          batch_id: batchId,
        };
      }
    }

    await this.db.query(
      `UPDATE platform.ingestion_batches
       SET status = 'processed'
       WHERE id = $1 AND project_id = $2 AND status = 'accepted'`,
      [batchId, projectId],
    );

    return {
      status: 'indexed',
      project_id: projectId,
      batch_id: batchId,
    };
  }

  async handleJobFailure(job: TelemetryJob, error: Error): Promise<boolean> {
    const maxAttempts = job.opts?.attempts ?? this.maxAttempts;
    if (job.attemptsMade < maxAttempts) {
      return false;
    }

    const envelope = job.data;
    const jobId =
      job.id ??
      buildTelemetryJobId(
        envelope.event_type === 'telemetry.index'
          ? 'telemetry.index'
          : 'telemetry.normalize',
        envelope.project_id,
        envelope.correlation_id,
      );

    await this.db.query(
      `INSERT INTO platform.dead_letters
         (project_id, queue_name, job_id, correlation_id, payload, failure_reason, attempts, replay_eligible)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, true)`,
      [
        envelope.project_id ?? null,
        TELEMETRY_QUEUE_NAME,
        jobId,
        envelope.correlation_id ?? null,
        JSON.stringify(envelope),
        error.message.slice(0, 1024),
        job.attemptsMade,
      ],
    );

    return true;
  }
}
