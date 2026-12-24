import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type {
  DbClient,
  DbPool,
  QueueDispatcher,
  QueueEventEnvelope,
  QueryResultRow,
} from '../outbox/types';
import {
  buildTelemetryJobId,
  type DedupeStore,
  TELEMETRY_QUEUE_NAME,
  TelemetryProcessor,
} from './telemetry-processor';

class InMemoryWorkerDb implements DbPool {
  linkedCount = 2;
  batchStatuses = new Map<string, string>();
  deadLetters: Array<{
    project_id: string | null;
    queue_name: string;
    job_id: string;
    failure_reason: string;
    attempts: number;
  }> = [];

  async query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    params: unknown[] = [],
  ): Promise<{ rows: T[] }> {
    const norm = text.replace(/\s+/g, ' ').trim();

    if (norm.startsWith('UPDATE platform.telemetry_events te')) {
      return {
        rows: Array.from({ length: this.linkedCount }, (_, i) => ({
          id: `evt_${i}`,
        })) as unknown as T[],
      };
    }

    if (norm.startsWith('UPDATE platform.ingestion_batches')) {
      const [batchId] = params as [string, string];
      this.batchStatuses.set(batchId, 'processed');
      return { rows: [] };
    }

    if (norm.startsWith('INSERT INTO platform.dead_letters')) {
      const [projectId, queueName, jobId, , , failureReason, attempts] =
        params as [
          string | null,
          string,
          string,
          string | null,
          string,
          string,
          number,
        ];
      this.deadLetters.push({
        project_id: projectId,
        queue_name: queueName,
        job_id: jobId,
        failure_reason: failureReason,
        attempts,
      });
      return { rows: [] };
    }

    throw new Error(`Unhandled SQL: ${norm}`);
  }

  async connect(): Promise<DbClient> {
    return {
      query: (text, params) => this.query(text, params),
      release: () => undefined,
    };
  }
}

class InMemoryDedupeStore implements DedupeStore {
  private readonly keys = new Set<string>();

  async setNx(key: string): Promise<boolean> {
    if (this.keys.has(key)) return false;
    this.keys.add(key);
    return true;
  }
}

describe('TelemetryProcessor', () => {
  it('normalizes telemetry, enqueues telemetry.index with deterministic jobId, and deduplicates repeats', async () => {
    const db = new InMemoryWorkerDb();
    const dedupeStore = new InMemoryDedupeStore();
    const enqueued: Array<{
      queue: string;
      name: string;
      jobId: string;
      data: QueueEventEnvelope;
    }> = [];

    const queue: QueueDispatcher = {
      async enqueue(queueName, jobName, data, options) {
        enqueued.push({
          queue: queueName,
          name: jobName,
          jobId: options.jobId,
          data,
        });
      },
    };

    const processor = new TelemetryProcessor({ db, dedupeStore, queue });

    const normalizeEnvelope: QueueEventEnvelope = {
      event_id: 'env_1',
      event_type: 'telemetry.normalize',
      schema_version: 1,
      occurred_at: '2026-12-18T14:32:08.157Z',
      project_id: 'proj_1',
      correlation_id: 'batch_1',
      producer: 'api.telemetry',
      payload: { batch_id: 'batch_1', event_ids: ['e1', 'e2'] },
    };

    const res1 = await processor.processJob({
      id: buildTelemetryJobId('telemetry.normalize', 'proj_1', 'batch_1'),
      name: 'telemetry.normalize',
      data: normalizeEnvelope,
      attemptsMade: 0,
    });
    assert.equal(res1.status, 'normalized');
    assert.equal(res1.linked_services, 2);
    assert.equal(enqueued.length, 1);
    assert.equal(enqueued[0]!.queue, TELEMETRY_QUEUE_NAME);
    assert.equal(
      enqueued[0]!.jobId,
      'telemetry.index__proj_1__batch_1',
    );

    // Duplicate delivery is idempotently skipped
    const resDup = await processor.processJob({
      id: buildTelemetryJobId('telemetry.normalize', 'proj_1', 'batch_1'),
      name: 'telemetry.normalize',
      data: normalizeEnvelope,
      attemptsMade: 0,
    });
    assert.equal(resDup.status, 'deduplicated');
    assert.equal(enqueued.length, 1);

    // Process telemetry.index
    const indexRes = await processor.processJob({
      id: enqueued[0]!.jobId,
      name: 'telemetry.index',
      data: enqueued[0]!.data,
      attemptsMade: 0,
    });
    assert.equal(indexRes.status, 'indexed');
    assert.equal(db.batchStatuses.get('batch_1'), 'processed');
  });

  it('records dead_letters only after retry attempts are exhausted', async () => {
    const db = new InMemoryWorkerDb();
    const processor = new TelemetryProcessor({ db, maxAttempts: 5 });

    const job = {
      id: 'telemetry.normalize__proj_1__batch_1',
      name: 'telemetry.normalize',
      data: {
        event_id: 'env_fail',
        event_type: 'telemetry.normalize' as const,
        schema_version: 1 as const,
        occurred_at: '2026-12-18T14:32:08.157Z',
        project_id: 'proj_1',
        correlation_id: 'batch_1',
        producer: 'api.telemetry',
        payload: { batch_id: 'batch_1' },
      },
      attemptsMade: 3,
      opts: { attempts: 5 },
    };

    const recordedEarly = await processor.handleJobFailure(
      job,
      new Error('transient db error'),
    );
    assert.equal(recordedEarly, false);
    assert.equal(db.deadLetters.length, 0);

    const recordedFinal = await processor.handleJobFailure(
      { ...job, attemptsMade: 5 },
      new Error('permanent db error'),
    );
    assert.equal(recordedFinal, true);
    assert.equal(db.deadLetters.length, 1);
    assert.equal(db.deadLetters[0]!.queue_name, 'telemetry');
    assert.equal(db.deadLetters[0]!.attempts, 5);
    assert.equal(db.deadLetters[0]!.failure_reason, 'permanent db error');
  });
});
