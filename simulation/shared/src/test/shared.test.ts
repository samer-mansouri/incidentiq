import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import {
  buildPropagationHeaders,
  createInMemorySimDb,
  createLogger,
  createServiceServer,
  createSpanRecorder,
  DEMO_PRODUCTS,
  DEMO_USERS,
  extractOrCreateTraceContext,
  extractSqlOperation,
  httpJson,
  HttpError,
  parseTraceparent,
  seedSimulationData,
  sendJson,
  shouldSkipSpanPath,
  type OtlpExportTracesRequest,
  type Queryable,
  type SimDb,
  withTransaction
} from '../index.js';

describe('trace helpers', () => {
  it('parses valid W3C traceparent and creates child span', () => {
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const parentSpanId = '00f067aa0ba902b7';
    const parsed = parseTraceparent(`00-${traceId}-${parentSpanId}-01`);
    assert.deepEqual(parsed, { traceId, parentSpanId, traceFlags: '01' });

    const ctx = extractOrCreateTraceContext({
      traceparent: `00-${traceId}-${parentSpanId}-01`,
      'x-request-id': 'req-123'
    });
    assert.equal(ctx.traceId, traceId);
    assert.notEqual(ctx.spanId, parentSpanId);
    assert.equal(ctx.parentSpanId, parentSpanId);
    assert.match(ctx.spanId, /^[a-f0-9]{16}$/);
    assert.equal(ctx.requestId, 'req-123');
    assert.equal(ctx.traceparent, `00-${traceId}-${ctx.spanId}-01`);

    const headers = buildPropagationHeaders(ctx);
    assert.equal(headers['traceparent'], ctx.traceparent);
    assert.equal(headers['x-request-id'], 'req-123');
  });

  it('rejects zero traceparent and generates fresh trace context', () => {
    assert.equal(parseTraceparent('00-00000000000000000000000000000000-00f067aa0ba902b7-01'), null);
    const ctx = extractOrCreateTraceContext({});
    assert.match(ctx.traceId, /^[a-f0-9]{32}$/);
    assert.match(ctx.spanId, /^[a-f0-9]{16}$/);
    assert.ok(ctx.requestId.length > 0);
  });
});

describe('structured logger', () => {
  it('emits schema_version 1 JSON and strips secrets, card data, and fault/benchmark labels', () => {
    const lines: string[] = [];
    const logger = createLogger('sim-test', {
      stream: {
        write(chunk: string) {
          lines.push(chunk);
          return true;
        }
      }
    });

    logger.info(
      'Payment processed with Bearer abc.def.ghi and sk-secret123456789',
      {
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        spanId: '00f067aa0ba902b7',
        requestId: 'req-456'
      },
      {
        order_ref: 'ord-1',
        secret_key: 'top-secret',
        card_number: '4111111111111111',
        fault_id: 'S01',
        benchmark_label: 'payment_503',
        scenario_id: 'S02',
        token: 'tok_123'
      }
    );

    assert.equal(lines.length, 1);
    const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
    assert.equal(parsed.schema_version, 1);
    assert.equal(parsed.service, 'sim-test');
    assert.equal(parsed.service_version, '0.1.0');
    assert.equal(parsed.environment, 'simulation');
    assert.equal(parsed.severity, 'INFO');
    assert.equal(parsed.trace_id, '4bf92f3577b34da6a3ce929d0e0e4736');
    assert.equal(parsed.span_id, '00f067aa0ba902b7');
    assert.equal(parsed.request_id, 'req-456');
    assert.ok(!String(parsed.message).includes('abc.def.ghi'));
    assert.ok(!String(parsed.message).includes('sk-secret123456789'));

    const attrs = parsed.attributes as Record<string, unknown>;
    assert.equal(attrs.order_ref, 'ord-1');
    assert.equal('secret_key' in attrs, false);
    assert.equal('card_number' in attrs, false);
    assert.equal('fault_id' in attrs, false);
    assert.equal('benchmark_label' in attrs, false);
    assert.equal('scenario_id' in attrs, false);
    assert.equal('token' in attrs, false);
  });
});

describe('seedSimulationData', () => {
  it('executes deterministic idempotent inserts for demo_users and products', async () => {
    const queries: Array<{ text: string; values?: unknown[] }> = [];
    const mockDb: Queryable = {
      async query(text, values) {
        queries.push({ text, values });
        return { rows: [], rowCount: 1, command: 'INSERT', oid: 0, fields: [] } as never;
      }
    };

    const res = await seedSimulationData(mockDb);
    assert.equal(res.usersSeeded, DEMO_USERS.length);
    assert.equal(res.productsSeeded, DEMO_PRODUCTS.length);
    assert.equal(queries.length, DEMO_USERS.length + DEMO_PRODUCTS.length);
    assert.ok(queries.every((q) => q.text.includes('ON CONFLICT') && q.text.includes('simulation.')));
  });
});

describe('transactions', () => {
  function fakeDb(answer: (sql: string) => Error | null) {
    const queries: string[] = [];
    const released: unknown[] = [];
    const db = {
      async connect() {
        return {
          async query(sql: string) {
            queries.push(sql);
            const failure = answer(sql);
            if (failure) throw failure;
            return { rows: [] };
          },
          release(err?: unknown) {
            released.push(err);
          }
        };
      }
    } as unknown as SimDb;
    return { db, queries, released };
  }

  it('returns a healthy connection to the pool after an ordinary query error', async () => {
    const { db, queries, released } = fakeDb((sql) => (sql === 'X' ? new Error('syntax') : null));
    await assert.rejects(withTransaction(db, (c) => c.query('X')), /syntax/);
    assert.deepEqual(queries, ['BEGIN', 'X', 'ROLLBACK']);
    assert.deepEqual(released, [undefined]);
  });

  it('discards a connection that stopped answering, without waiting for a rollback', async () => {
    const { db, queries, released } = fakeDb((sql) => (sql === 'X' ? new Error('Query read timeout') : null));
    await assert.rejects(withTransaction(db, (c) => c.query('X')), /Query read timeout/);
    assert.deepEqual(queries, ['BEGIN', 'X']);
    assert.ok(released[0] instanceof Error);
  });

  it('discards a connection whose rollback fails', async () => {
    const { db, released } = fakeDb((sql) => (sql === 'BEGIN' ? null : new Error('terminated')));
    await assert.rejects(withTransaction(db, (c) => c.query('X')), /terminated/);
    assert.ok(released[0] instanceof Error);
  });
});

describe('span recording and OTLP export', () => {
  it('extracts SQL keyword only and skips /health, /ready, and /internal/* paths', () => {
    assert.equal(extractSqlOperation('  SELECT * FROM simulation.products WHERE id = $1'), 'SELECT');
    assert.equal(extractSqlOperation('/* c */ INSERT INTO simulation.orders VALUES (1)'), 'INSERT');
    assert.equal(extractSqlOperation('-- comment\nUPDATE simulation.products SET stock_qty = 0'), 'UPDATE');
    assert.equal(shouldSkipSpanPath('/health'), true);
    assert.equal(shouldSkipSpanPath('/ready'), true);
    assert.equal(shouldSkipSpanPath('/internal'), true);
    assert.equal(shouldSkipSpanPath('/internal/fault'), true);
    assert.equal(shouldSkipSpanPath('/orders/checkout'), false);
  });

  it('records server, client, and DB spans with proper parent-child linkage and duration_ms on failures', async () => {
    const exported: OtlpExportTracesRequest[] = [];
    const logs: string[] = [];
    const logger = createLogger('sim-caller', {
      serviceVersion: '2.3.4',
      stream: {
        write(chunk: string) {
          logs.push(chunk);
          return true;
        }
      }
    });
    const callerRecorder = createSpanRecorder({
      serviceName: 'sim-caller',
      serviceVersion: '2.3.4',
      environment: 'test',
      maxBatchSize: 100,
      flushIntervalMs: 5000,
      exporter: async (payload) => {
        exported.push(payload);
      }
    });
    const calleeRecorder = createSpanRecorder({
      serviceName: 'sim-callee',
      serviceVersion: '1.0.0',
      environment: 'test',
      maxBatchSize: 100,
      flushIntervalMs: 5000,
      exporter: async (payload) => {
        exported.push(payload);
      }
    });

    const db = createInMemorySimDb();
    await seedSimulationData(db);

    const callee = createServiceServer({
      serviceName: 'sim-callee',
      logger,
      spanRecorder: calleeRecorder,
      handler: async ({ res, url, traceCtx }) => {
        if (url.pathname === '/work') {
          sendJson(res, 200, { ok: true }, traceCtx);
        }
      }
    });
    await new Promise<void>((resolve) => callee.listen(0, '127.0.0.1', resolve));
    const calleeUrl = `http://127.0.0.1:${(callee.address() as AddressInfo).port}`;

    const caller = createServiceServer({
      serviceName: 'sim-caller',
      logger,
      spanRecorder: callerRecorder,
      handler: async ({ res, url, traceCtx }) => {
        if (url.pathname === '/chain') {
          await db.query('SELECT id, sku, name, price_cents, stock_qty, updated_at FROM simulation.products ORDER BY sku ASC');
          await httpJson(`${calleeUrl}/work`, { peerService: 'sim-callee' });
          sendJson(res, 200, { ok: true }, traceCtx);
          return;
        }
        if (url.pathname === '/fail') {
          throw new HttpError(400, 'bad_input', 'Invalid input');
        }
        if (url.pathname === '/internal/fault') {
          sendJson(res, 200, { active: false }, traceCtx);
        }
      }
    });
    await new Promise<void>((resolve) => caller.listen(0, '127.0.0.1', resolve));
    const callerUrl = `http://127.0.0.1:${(caller.address() as AddressInfo).port}`;

    const rootTraceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const rootParentSpanId = '00f067aa0ba902b7';

    try {
      await httpJson(`${callerUrl}/health`);
      await httpJson(`${callerUrl}/ready`);
      await httpJson(`${callerUrl}/internal/fault`);
      const ok = await httpJson(`${callerUrl}/chain`, {
        headers: { traceparent: `00-${rootTraceId}-${rootParentSpanId}-01` }
      });
      assert.equal(ok.status, 200);

      const fail = await httpJson(`${callerUrl}/fail`);
      assert.equal(fail.status, 400);

      await callerRecorder.shutdown();
      await calleeRecorder.shutdown();
    } finally {
      await new Promise<void>((resolve) => caller.close(() => resolve()));
      await new Promise<void>((resolve) => callee.close(() => resolve()));
    }

    const allSpans = exported.flatMap((batch) =>
      batch.resourceSpans.flatMap((rs) =>
        rs.scopeSpans.flatMap((ss) =>
          ss.spans.map((span) => ({
            service: rs.resource.attributes.find((a) => a.key === 'service.name')?.value,
            version: rs.resource.attributes.find((a) => a.key === 'service.version')?.value,
            span
          }))
        )
      )
    );

    // No /health, /ready, or /internal/* spans
    assert.ok(!allSpans.some((s) => s.span.name.includes('/health')));
    assert.ok(!allSpans.some((s) => s.span.name.includes('/ready')));
    assert.ok(!allSpans.some((s) => s.span.name.includes('/internal/')));

    const callerServer = allSpans.find((s) => s.span.name === 'GET /chain');
    const callerClient = allSpans.find((s) => s.span.name === 'GET /work' && s.span.kind === 3);
    const calleeServer = allSpans.find((s) => s.span.name === 'GET /work' && s.span.kind === 2);
    const dbSpan = allSpans.find((s) => s.span.name === 'DB SELECT');

    assert.ok(callerServer);
    assert.ok(callerClient);
    assert.ok(calleeServer);
    assert.ok(dbSpan);

    // Parent-child linkage: root -> callerServer -> callerClient -> calleeServer
    assert.equal(callerServer.span.parentSpanId, rootParentSpanId);
    assert.equal(callerClient.span.parentSpanId, callerServer.span.spanId);
    assert.equal(calleeServer.span.parentSpanId, callerClient.span.spanId);
    assert.equal(dbSpan.span.parentSpanId, callerServer.span.spanId);
    assert.deepEqual(callerServer.version, { stringValue: '2.3.4' });

    // peer.service on HTTP client span
    const peerSvc = callerClient.span.attributes.find((a) => a.key === 'peer.service');
    assert.deepEqual(peerSvc?.value, { stringValue: 'sim-callee' });

    // DB span has peer.kind=database, db.system=postgresql, db.operation=SELECT, and NO raw SQL
    const dbAttrs = Object.fromEntries(dbSpan.span.attributes.map((a) => [a.key, a.value]));
    assert.deepEqual(dbAttrs['peer.kind'], { stringValue: 'database' });
    assert.deepEqual(dbAttrs['db.system'], { stringValue: 'postgresql' });
    assert.deepEqual(dbAttrs['db.operation'], { stringValue: 'SELECT' });
    assert.ok(!JSON.stringify(dbSpan.span).includes('simulation.products'));

    // Failed request log includes duration_ms and service_version
    const parsedLogs = logs.map((l) => JSON.parse(l) as Record<string, unknown>);
    const failLog = parsedLogs.find((l) => l.message === 'Request failed');
    assert.ok(failLog);
    assert.equal(failLog.service_version, '2.3.4');
    assert.equal(typeof (failLog.attributes as Record<string, unknown>).duration_ms, 'number');
  });

  it('bounds span buffer and never blocks when exporter fails', async () => {
    const sentCounts: number[] = [];
    const recorder = createSpanRecorder({
      serviceName: 'sim-bounded',
      maxBatchSize: 100,
      maxBufferSize: 5,
      flushIntervalMs: 60_000,
      exporter: async (payload) => {
        sentCounts.push(payload.resourceSpans[0]!.scopeSpans[0]!.spans.length);
        throw new Error('collector down');
      }
    });
    for (let i = 0; i < 8; i++) {
      recorder.record({
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        spanId: `000000000000000${i + 1}`,
        name: `op-${i}`,
        kind: 'INTERNAL',
        startTimeUnixNano: '1700000000000000000',
        endTimeUnixNano: '1700000000001000000',
        status: 'OK',
        attributes: {}
      });
    }
    assert.equal(recorder.pendingCount(), 5);
    await recorder.flush();
    assert.equal(recorder.pendingCount(), 0);
    assert.deepEqual(sentCounts, [5]);
  });
});
