import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPropagationHeaders,
  createLogger,
  DEMO_PRODUCTS,
  DEMO_USERS,
  extractOrCreateTraceContext,
  parseTraceparent,
  seedSimulationData,
  type Queryable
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
