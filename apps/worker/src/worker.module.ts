import {
  Injectable,
  Module,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { Queue, Worker } from 'bullmq';
import IORedis from 'ioredis';
import { Pool } from 'pg';
import { DetectionModule } from './detection/detection.module';
import { DetectionService } from './detection/detection.service';
import type { InvestigationExecuteJobPayload } from './detection/detection.types';
import { InvestigationHandler } from './detection/investigation.handler';
import type { KnowledgeSourceType } from './knowledge/chunker';
import {
  type DbClientLike,
  type DbExecutorLike,
  KnowledgeIndexer,
  type SourceFileInput,
} from './knowledge/indexer';
import { HttpQdrantClient } from './knowledge/qdrant';
import { OutboxPoller } from './outbox/outbox-poller';
import type {
  DbPool,
  QueueDispatcher,
  QueueEventEnvelope,
  QueueJobOptions,
  QueryResultRow,
} from './outbox/types';
import {
  TELEMETRY_QUEUE_NAME,
  TelemetryProcessor,
} from './telemetry/telemetry-processor';
import {
  type BullMqWorkerLike,
  createTelemetryWorker,
} from './telemetry/telemetry.worker';

class PgKnowledgeDb implements DbExecutorLike {
  constructor(private readonly pool: Pool) {}

  async query<T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = [],
  ): Promise<{ rows: T[] }> {
    const res = await this.pool.query(sql, params);
    return { rows: res.rows as T[] };
  }

  async withTransaction<T>(fn: (client: DbClientLike) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const wrapped: DbClientLike = {
        query: async <R = Record<string, unknown>>(
          sql: string,
          params: unknown[] = [],
        ) => {
          const res = await client.query(sql, params);
          return { rows: res.rows as R[] };
        },
      };
      const result = await fn(wrapped);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
}

@Injectable()
export class WorkerRuntimeService implements OnModuleInit, OnModuleDestroy {
  private pool: Pool | null = null;
  private redis: IORedis | null = null;
  private poller: OutboxPoller | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private detectionTimer: NodeJS.Timeout | null = null;
  private queues = new Map<string, Queue>();
  private workers: Array<{ close(): Promise<void> }> = [];

  constructor(
    private readonly detectionService: DetectionService,
    private readonly investigationHandler: InvestigationHandler,
  ) {}

  async onModuleInit(): Promise<void> {
    if (process.env.WORKER_DISABLE_RUNTIME === 'true') {
      return;
    }

    const dbUrl = process.env.DATABASE_URL_PLATFORM;
    if (!dbUrl) {
      throw new Error('DATABASE_URL_PLATFORM is required for worker runtime');
    }

    const redisUrl = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';
    const qdrantUrl = process.env.QDRANT_URL ?? 'http://127.0.0.1:6333';

    this.pool = new Pool({ connectionString: dbUrl, max: 10 });
    this.redis = new IORedis(redisUrl, { maxRetriesPerRequest: null });

    const dbPool: DbPool = {
      query: async <T extends QueryResultRow = QueryResultRow>(
        text: string,
        params?: unknown[],
      ) => {
        const res = await this.pool!.query<T>(text, params);
        return { rows: res.rows };
      },
      connect: async () => {
        const client = await this.pool!.connect();
        return {
          query: async <T extends QueryResultRow = QueryResultRow>(
            text: string,
            params?: unknown[],
          ) => {
            const res = await client.query<T>(text, params);
            return { rows: res.rows };
          },
          release: () => client.release(),
        };
      },
    };

    const connection = this.redis;

    const getQueue = (name: string): Queue => {
      let q = this.queues.get(name);
      if (!q) {
        q = new Queue(name, { connection });
        this.queues.set(name, q);
      }
      return q;
    };

    const dispatcher: QueueDispatcher = {
      enqueue: async (
        queueName: string,
        jobName: string,
        data: QueueEventEnvelope,
        options: QueueJobOptions,
      ) => {
        const queue = getQueue(queueName);
        await queue.add(jobName, data, options);
      },
    };

    this.poller = new OutboxPoller({ db: dbPool, dispatcher });

    const telemetryProcessor = new TelemetryProcessor({
      db: dbPool,
      dedupeStore: {
        setNx: async (key, value, ttlSeconds) => {
          const res = await connection.set(key, value, 'EX', ttlSeconds, 'NX');
          return res === 'OK';
        },
      },
      queue: dispatcher,
    });

    const telemetryWorker: BullMqWorkerLike = createTelemetryWorker(
      telemetryProcessor,
      (queueName, processor) =>
        new Worker<QueueEventEnvelope>(
          queueName,
          async (job) =>
            processor({
              id: job.id,
              name: job.name,
              data: job.data,
              attemptsMade: job.attemptsMade,
              opts: { attempts: job.opts.attempts },
            }),
          { connection },
        ) as unknown as BullMqWorkerLike,
    );
    this.workers.push(telemetryWorker);

    const indexer = new KnowledgeIndexer(
      new PgKnowledgeDb(this.pool),
      new HttpQdrantClient(qdrantUrl),
    );
    const knowledgeWorker = new Worker<QueueEventEnvelope>(
      'knowledge',
      async (job) => {
        const payload = (job.data?.payload ?? {}) as {
          source_id?: string;
          source_type?: KnowledgeSourceType;
          revision?: string;
          files?: SourceFileInput[];
        };
        if (!job.data?.project_id || !payload.source_id || !payload.files?.length) {
          return { skipped: true };
        }
        return indexer.indexSource({
          projectId: job.data.project_id,
          sourceId: payload.source_id,
          sourceType: payload.source_type ?? 'runbook',
          revision: payload.revision ?? `rev-${Date.now()}`,
          files: payload.files,
        });
      },
      { connection },
    );
    this.workers.push(knowledgeWorker);

    const investigationWorker = new Worker<QueueEventEnvelope>(
      'investigation',
      async (job) => {
        const payload = (job.data?.payload ?? {}) as Partial<InvestigationExecuteJobPayload>;
        if (!payload.investigation_id || !payload.incident_id || !payload.project_id) {
          return { skipped: true };
        }
        return this.investigationHandler.execute(
          payload as InvestigationExecuteJobPayload,
        );
      },
      { connection },
    );
    this.workers.push(investigationWorker);

    const pollIntervalMs = Number(process.env.OUTBOX_POLL_INTERVAL_MS ?? 1000);
    this.pollTimer = setInterval(() => {
      void this.poller?.pollOnce().catch((err) => {
        console.error('Outbox poll error:', err);
      });
    }, pollIntervalMs);

    const detectionIntervalMs = Number(process.env.DETECTION_INTERVAL_MS ?? 15000);
    this.detectionTimer = setInterval(() => {
      void this.runDetectionSweep().catch((err) => {
        console.error('Detection sweep error:', err);
      });
    }, detectionIntervalMs);

    void TELEMETRY_QUEUE_NAME;
  }

  private async runDetectionSweep(): Promise<void> {
    if (!this.pool) return;
    const res = await this.pool.query<{ id: string }>(
      `SELECT id FROM platform.projects`,
    );
    const nowMs = Date.now();
    const finalizedEndMs = Math.floor((nowMs - 10_000) / 60_000) * 60_000;
    const windowStartIso = new Date(finalizedEndMs - 60_000).toISOString();
    for (const row of res.rows) {
      await this.detectionService.evaluateWindowFromDb({
        projectId: row.id,
        windowStartIso,
        nowMs,
      });
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.detectionTimer) clearInterval(this.detectionTimer);
    for (const w of this.workers) {
      await w.close();
    }
    for (const q of this.queues.values()) {
      await q.close();
    }
    if (this.redis) {
      await this.redis.quit();
    }
    if (this.pool) {
      await this.pool.end();
    }
  }
}

@Module({
  imports: [DetectionModule],
  providers: [WorkerRuntimeService],
  exports: [DetectionModule],
})
export class WorkerModule {}
