import * as fs from 'node:fs/promises';
import * as path from 'node:path';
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
import {
  LATE_EVENT_GRACE_MS,
  WINDOW_DURATION_MS,
} from './detection/detection.rules';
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
import { NotificationDispatcher } from './notifications';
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
  private notificationTimer: NodeJS.Timeout | null = null;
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
          type?: KnowledgeSourceType;
          uri?: string;
          revision?: string;
          files?: SourceFileInput[];
        };
        if (!job.data?.project_id || !payload.source_id) {
          return { skipped: true };
        }
        const files =
          payload.files && payload.files.length > 0
            ? payload.files
            : payload.uri
              ? await loadFilesFromUri(payload.uri)
              : [];
        if (files.length === 0) {
          return { skipped: true, reason: 'no_files_resolved' };
        }
        return indexer.indexSource({
          projectId: job.data.project_id,
          sourceId: payload.source_id,
          sourceType: payload.source_type ?? payload.type ?? 'runbook',
          revision: payload.revision ?? `rev-${Date.now()}`,
          files,
          collectionName:
            process.env.QDRANT_COLLECTION_NAME ??
            'knowledge_chunks__fixture_fixture_hash_dim64',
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
    const notifications = new NotificationDispatcher({ db: dbPool });
    let notifying = false;
    this.notificationTimer = setInterval(() => {
      if (notifying) return;
      notifying = true;
      void notifications
        .enqueuePending()
        .then(() => notifications.dispatchOnce())
        .catch((err) => {
          console.error('Notification dispatch error:', err);
        })
        .finally(() => {
          notifying = false;
        });
    }, 10_000);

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
    const finalizedEndMs =
      Math.floor((nowMs - LATE_EVENT_GRACE_MS) / WINDOW_DURATION_MS) *
      WINDOW_DURATION_MS;
    const windowStarts = [
      new Date(finalizedEndMs - 2 * WINDOW_DURATION_MS).toISOString(),
      new Date(finalizedEndMs - WINDOW_DURATION_MS).toISOString(),
    ];
    for (const row of res.rows) {
      for (const windowStartIso of windowStarts) {
        await this.detectionService.evaluateWindowFromDb({
          projectId: row.id,
          windowStartIso,
          nowMs,
        });
      }
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.detectionTimer) clearInterval(this.detectionTimer);
    if (this.notificationTimer) clearInterval(this.notificationTimer);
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

const TEXT_EXTENSIONS = new Set([
  '.md',
  '.ts',
  '.js',
  '.mjs',
  '.py',
  '.json',
  '.yaml',
  '.yml',
  '.sql',
  '.txt',
]);

const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', '.venv', 'coverage']);

const KNOWN_SERVICES = [
  'payment',
  'order',
  'inventory',
  'auth',
  'gateway',
  'api',
  'worker',
  'ai-engine',
  'telemetry-adapter',
  'sim-controller',
];

function inferServiceSlug(relPath: string): string | null {
  const lower = relPath.toLowerCase();
  for (const svc of KNOWN_SERVICES) {
    if (lower.includes(svc)) return svc;
  }
  return null;
}

async function loadFilesFromUri(rawUri: string): Promise<SourceFileInput[]> {
  const repoRoot = process.env.KNOWLEDGE_ROOT_DIR
    ? path.resolve(process.env.KNOWLEDGE_ROOT_DIR)
    : path.resolve(__dirname, '../../..');
  const cleaned = rawUri.replace(/^file:\/\//, '').replace(/^\/+/, '');
  const target = path.resolve(repoRoot, cleaned);
  if (target !== repoRoot && !target.startsWith(repoRoot + path.sep)) {
    return [];
  }

  let stat;
  try {
    stat = await fs.stat(target);
  } catch {
    return [];
  }

  if (stat.isFile()) {
    const rel = path.relative(repoRoot, target).replace(/\\/g, '/');
    const content = await fs.readFile(target, 'utf8');
    return [{ path: rel, content, service_slug: inferServiceSlug(rel) }];
  }

  if (!stat.isDirectory()) {
    return [];
  }

  const results: SourceFileInput[] = [];
  async function walk(dir: string): Promise<void> {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile() && TEXT_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
        const rel = path.relative(repoRoot, full).replace(/\\/g, '/');
        const content = await fs.readFile(full, 'utf8');
        results.push({ path: rel, content, service_slug: inferServiceSlug(rel) });
      }
    }
  }
  await walk(target);
  return results;
}

@Module({
  imports: [DetectionModule],
  providers: [WorkerRuntimeService],
  exports: [DetectionModule],
})
export class WorkerModule {}
