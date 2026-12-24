import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildDeterministicOutboxJobId,
  computeExponentialBackoffMs,
  OutboxPoller,
  resolveQueueName,
} from './outbox-poller';
import type {
  DbClient,
  DbPool,
  QueueDispatcher,
  QueueEventEnvelope,
  QueryResultRow,
} from './types';

interface OutboxRecord {
  id: string;
  event_type: string;
  project_id: string | null;
  correlation_id: string | null;
  payload: QueueEventEnvelope;
  state: 'pending' | 'dispatched' | 'failed';
  attempts: number;
  next_attempt_at: string;
}

class InMemoryOutboxDb implements DbPool {
  rows: OutboxRecord[] = [];
  deadLetters: Array<{
    project_id: string | null;
    queue_name: string;
    job_id: string;
    correlation_id: string | null;
    payload: unknown;
    failure_reason: string;
    attempts: number;
  }> = [];

  async query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    params: unknown[] = [],
  ): Promise<{ rows: T[] }> {
    const norm = text.replace(/\s+/g, ' ').trim();
    if (norm === 'BEGIN' || norm === 'COMMIT' || norm === 'ROLLBACK') {
      return { rows: [] };
    }

    if (norm.startsWith('SELECT id, event_type, project_id')) {
      const limit = params[0] as number;
      const pending = this.rows
        .filter((r) => r.state === 'pending')
        .slice(0, limit);
      return { rows: pending as unknown as T[] };
    }

    if (norm.startsWith("UPDATE platform.outbox SET state = 'dispatched'")) {
      const id = params[0] as string;
      const row = this.rows.find((r) => r.id === id);
      if (row) row.state = 'dispatched';
      return { rows: [] };
    }

    if (norm.startsWith("UPDATE platform.outbox SET state = 'failed'")) {
      const [attempts, id] = params as [number, string];
      const row = this.rows.find((r) => r.id === id);
      if (row) {
        row.state = 'failed';
        row.attempts = attempts;
      }
      return { rows: [] };
    }

    if (norm.startsWith('UPDATE platform.outbox SET attempts = $1')) {
      const [attempts, , id] = params as [number, string, string];
      const row = this.rows.find((r) => r.id === id);
      if (row) row.attempts = attempts;
      return { rows: [] };
    }

    if (norm.startsWith('INSERT INTO platform.dead_letters')) {
      const [
        projectId,
        queueName,
        jobId,
        correlationId,
        payloadJson,
        failureReason,
        attempts,
      ] = params as [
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
        correlation_id: correlationId,
        payload: JSON.parse(payloadJson),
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

describe('OutboxPoller', () => {
  it('computes bounded exponential backoff and deterministic jobIds', () => {
    assert.equal(computeExponentialBackoffMs(1, 1000, 10000), 1000);
    assert.equal(computeExponentialBackoffMs(2, 1000, 10000), 2000);
    assert.equal(computeExponentialBackoffMs(3, 1000, 10000), 4000);
    assert.equal(computeExponentialBackoffMs(5, 1000, 10000), 10000);
    assert.equal(resolveQueueName('telemetry.normalize'), 'telemetry');
    assert.equal(resolveQueueName('telemetry.index'), 'telemetry');
    assert.equal(
      buildDeterministicOutboxJobId('telemetry.normalize', 'ob_1', {
        project_id: 'proj_1',
        correlation_id: 'batch_1',
      }),
      'telemetry.normalize__proj_1__batch_1__ob_1',
    );
  });

  it('dispatches pending outbox events with deterministic jobId and marks dispatched', async () => {
    const db = new InMemoryOutboxDb();
    const enqueued: Array<{ queue: string; name: string; jobId: string }> = [];
    const dispatcher: QueueDispatcher = {
      async enqueue(queueName, jobName, _data, options) {
        enqueued.push({ queue: queueName, name: jobName, jobId: options.jobId });
      },
    };

    db.rows.push({
      id: 'outbox_1',
      event_type: 'telemetry.normalize',
      project_id: 'proj_a',
      correlation_id: 'batch_a',
      payload: {
        event_id: 'evt_1',
        event_type: 'telemetry.normalize',
        schema_version: 1,
        occurred_at: '2026-12-18T14:32:08.157Z',
        project_id: 'proj_a',
        correlation_id: 'batch_a',
        producer: 'api.telemetry',
        payload: { batch_id: 'batch_a' },
      },
      state: 'pending',
      attempts: 0,
      next_attempt_at: new Date().toISOString(),
    });

    const poller = new OutboxPoller({ db, dispatcher });
    const res = await poller.pollOnce();

    assert.equal(res.dispatched, 1);
    assert.equal(res.retried, 0);
    assert.equal(res.deadLettered, 0);
    assert.equal(db.rows[0]!.state, 'dispatched');
    assert.equal(enqueued.length, 1);
    assert.equal(enqueued[0]!.queue, 'telemetry');
    assert.equal(
      enqueued[0]!.jobId,
      'telemetry.normalize__proj_a__batch_a__outbox_1',
    );
  });

  it('retries failed dispatches with exponential backoff and dead-letters on 5th attempt', async () => {
    const db = new InMemoryOutboxDb();
    const dispatcher: QueueDispatcher = {
      async enqueue() {
        throw new Error('Redis connection refused');
      },
    };

    db.rows.push({
      id: 'outbox_fail',
      event_type: 'telemetry.normalize',
      project_id: 'proj_a',
      correlation_id: 'batch_fail',
      payload: {
        event_id: 'evt_fail',
        event_type: 'telemetry.normalize',
        schema_version: 1,
        occurred_at: '2026-12-18T14:32:08.157Z',
        project_id: 'proj_a',
        correlation_id: 'batch_fail',
        producer: 'api.telemetry',
        payload: { batch_id: 'batch_fail' },
      },
      state: 'pending',
      attempts: 0,
      next_attempt_at: new Date().toISOString(),
    });

    const poller = new OutboxPoller({ db, dispatcher, maxAttempts: 5 });

    for (let i = 1; i <= 4; i++) {
      const res = await poller.pollOnce();
      assert.equal(res.retried, 1);
      assert.equal(res.deadLettered, 0);
      assert.equal(db.rows[0]!.state, 'pending');
      assert.equal(db.rows[0]!.attempts, i);
    }

    const finalRes = await poller.pollOnce();
    assert.equal(finalRes.retried, 0);
    assert.equal(finalRes.deadLettered, 1);
    assert.equal(db.rows[0]!.state, 'failed');
    assert.equal(db.rows[0]!.attempts, 5);
    assert.equal(db.deadLetters.length, 1);
    assert.equal(db.deadLetters[0]!.queue_name, 'telemetry');
    assert.equal(db.deadLetters[0]!.attempts, 5);
    assert.match(db.deadLetters[0]!.failure_reason, /Redis connection refused/);
  });
});
