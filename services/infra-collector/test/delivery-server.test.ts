import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DeliveryClient } from '../src/delivery.js';
import { CollectorMetrics } from '../src/metrics.js';
import { createCollectorServer } from '../src/server.js';
import type { AdapterContext, InfraEvent } from '../src/types.js';

function makeEvent(overrides: Partial<InfraEvent> = {}): InfraEvent {
  return {
    schema_version: 1,
    event_key: overrides.event_key ?? 'k1',
    source_type: overrides.source_type ?? 'docker',
    environment: 'test',
    event_time: overrides.event_time ?? '2026-12-26T04:50:00.000Z',
    observed_time: overrides.observed_time ?? '2026-12-26T04:50:00.000Z',
    severity: overrides.severity ?? 'info',
    category: overrides.category ?? 'lifecycle',
    operation: overrides.operation ?? 'start',
    message: overrides.message ?? 'container started',
  };
}

describe('DeliveryClient', () => {
  it('deduplicates repeated event_keys within 5 minute window and aggregates occurrences', async () => {
    let nowMs = 1_000_000;
    const deliveredBatches: unknown[] = [];
    const client = new DeliveryClient({
      apiBaseUrl: 'http://127.0.0.1:4000',
      sourceKey: 'src_test',
      dedupWindowMs: 300_000,
      nowFn: () => nowMs,
      fetchImpl: async (_url, init) => {
        deliveredBatches.push(JSON.parse(String(init?.body)));
        return new Response('{}', { status: 202 });
      },
    });

    const r1 = client.enqueueEvents([makeEvent({ event_key: 'dup-key', observed_time: '2026-12-26T04:50:00.000Z' })]);
    const r2 = client.enqueueEvents([makeEvent({ event_key: 'dup-key', observed_time: '2026-12-26T04:51:00.000Z' })]);
    assert.equal(r1.enqueued, 1);
    assert.equal(r2.deduplicated, 1);
    assert.equal(client.queueDepth, 1);
    assert.equal(client.getDedupCount('dup-key'), 2);

    await client.flush();
    assert.equal(deliveredBatches.length, 1);
    const batch = deliveredBatches[0] as { events: InfraEvent[] };
    assert.equal(batch.events.length, 1);
    assert.equal(batch.events[0]!.attributes?.collector_occurrences, 2);

    // After 5 minute window expires, same key is accepted again
    nowMs += 300_001;
    const r3 = client.enqueueEvents([makeEvent({ event_key: 'dup-key' })]);
    assert.equal(r3.enqueued, 1);
  });

  it('drops oldest info events first when queue overflows', () => {
    const metrics = new CollectorMetrics();
    const client = new DeliveryClient({
      apiBaseUrl: 'http://127.0.0.1:4000',
      sourceKey: 'src_test',
      metrics,
      maxQueueSize: 3,
      dedupWindowMs: 0,
    });

    client.enqueueEvents([
      makeEvent({ event_key: 'e1', severity: 'error' }),
      makeEvent({ event_key: 'i1', severity: 'info' }),
      makeEvent({ event_key: 'i2', severity: 'info' }),
      makeEvent({ event_key: 'e2', severity: 'critical' }),
    ]);

    assert.equal(client.queueDepth, 3);
    assert.equal(client.dropped, 1);
    assert.equal(metrics.dropped, 1);
  });

  it('retries 429 with Retry-After and 5xx with exponential backoff, never retries 400/401/403', async () => {
    const sleeps: number[] = [];
    const calls: string[] = [];
    let attempt = 0;
    const client = new DeliveryClient({
      apiBaseUrl: 'http://127.0.0.1:4000',
      sourceKey: 'src_key_123',
      baseBackoffMs: 100,
      maxBackoffMs: 1000,
      maxRetries: 3,
      randomFn: () => 0.5,
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
      fetchImpl: async (url, init) => {
        calls.push(`${String(url)}:${(init?.headers as Record<string, string>)['x-source-key']}`);
        attempt += 1;
        if (attempt === 1) {
          return new Response('', { status: 429, headers: { 'retry-after': '2' } });
        }
        if (attempt === 2) {
          return new Response('', { status: 503 });
        }
        return new Response('{}', { status: 202 });
      },
    });

    client.enqueueEvents([makeEvent({ event_key: 'retry-1' })]);
    await client.flush();
    assert.equal(attempt, 3);
    assert.equal(client.delivered, 1);
    assert.equal(sleeps[0], 2000);
    assert.equal(sleeps[1], 150);
    assert.equal(calls[0], 'http://127.0.0.1:4000/api/v1/infrastructure/events:src_key_123');

    // Permanent failures: 400, 401, 403 must not retry
    for (const status of [400, 401, 403]) {
      let count = 0;
      const permClient = new DeliveryClient({
        apiBaseUrl: 'http://127.0.0.1:4000',
        sourceKey: 'src_key',
        maxRetries: 4,
        sleepFn: async () => {
          throw new Error('must not sleep on permanent failure');
        },
        fetchImpl: async () => {
          count += 1;
          return new Response('', { status });
        },
      });
      permClient.enqueueEvents([makeEvent({ event_key: `perm-${status}` })]);
      await permClient.flush();
      assert.equal(count, 1);
      assert.equal(permClient.dropped, 1);
      assert.ok(permClient.currentLastError?.includes(String(status)));
    }
  });

  it('sends heartbeat and deployment records to expected endpoints', async () => {
    const requests: Array<{ url: string; body: unknown }> = [];
    const client = new DeliveryClient({
      apiBaseUrl: 'http://127.0.0.1:4000',
      sourceKey: 'src_hb',
      fetchImpl: async (url, init) => {
        requests.push({ url: String(url), body: JSON.parse(String(init?.body)) });
        return new Response('{}', { status: 200 });
      },
    });

    client.enqueueDeployments([
      {
        schema_version: 1,
        external_key: 'dep-1',
        service: 'order',
        environment: 'test',
        kind: 'deploy',
        revision: 'r1',
        status: 'succeeded',
        started_at: '2026-12-26T04:50:00.000Z',
      },
    ]);
    await client.stopAndFlush();
    const hbOk = await client.sendHeartbeat();
    assert.equal(hbOk, true);
    assert.equal(requests[0]!.url, 'http://127.0.0.1:4000/api/v1/infrastructure/deployments');
    assert.equal(requests[1]!.url, 'http://127.0.0.1:4000/api/v1/infrastructure/heartbeat');
    assert.deepEqual(Object.keys(requests[1]!.body as Record<string, unknown>).sort(), [
      'collector_version',
      'delivered',
      'dropped',
      'last_error',
      'queue_depth',
    ]);
  });
});

describe('HTTP receiver', () => {
  const ctx: AdapterContext = {
    environment: 'test',
    serviceMap: {},
    now: () => '2026-12-26T04:55:00.000Z',
  };

  it('refuses to start without COLLECTOR_INBOUND_TOKEN', () => {
    const metrics = new CollectorMetrics();
    const delivery = new DeliveryClient({ apiBaseUrl: 'http://127.0.0.1:4000', sourceKey: 'k', metrics });
    assert.throws(() =>
      createCollectorServer({
        inboundToken: '   ',
        context: ctx,
        delivery,
        metrics,
      }),
    );
  });

  it('enforces bearer auth, 1 MiB body limit, /health and /metrics', async () => {
    const metrics = new CollectorMetrics();
    const delivery = new DeliveryClient({
      apiBaseUrl: 'http://127.0.0.1:4000',
      sourceKey: 'k',
      metrics,
    });
    const server = createCollectorServer({
      inboundToken: 'collector-secret-token',
      context: ctx,
      delivery,
      metrics,
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const health = await fetch(`${baseUrl}/health`);
      assert.equal(health.status, 200);

      const unauth = await fetch(`${baseUrl}/v1/alertmanager`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(unauth.status, 401);

      const wrongToken = await fetch(`${baseUrl}/v1/alertmanager`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer wrong-token',
        },
        body: '{}',
      });
      assert.equal(wrongToken.status, 401);

      const accepted = await fetch(`${baseUrl}/v1/alertmanager`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer collector-secret-token',
        },
        body: JSON.stringify({
          status: 'firing',
          alerts: [
            {
              status: 'firing',
              labels: { alertname: 'TestAlert', service: 'order', severity: 'warning' },
              annotations: { summary: 'High latency' },
              startsAt: '2026-12-26T04:50:00Z',
              fingerprint: 'fp1',
            },
          ],
        }),
      });
      assert.equal(accepted.status, 202);
      const acceptedBody = (await accepted.json()) as { events_enqueued: number };
      assert.equal(acceptedBody.events_enqueued, 1);

      const tooLarge = await fetch(`${baseUrl}/v1/alertmanager`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer collector-secret-token',
        },
        body: JSON.stringify({ padding: 'x'.repeat(1024 * 1024 + 64) }),
      });
      assert.equal(tooLarge.status, 413);

      const metricsRes = await fetch(`${baseUrl}/metrics`);
      assert.equal(metricsRes.status, 200);
      const metricsText = await metricsRes.text();
      assert.ok(metricsText.includes('infra_collector_queue_depth 1'));
      assert.ok(metricsText.includes('infra_collector_adapter_events_total{adapter="alertmanager"} 1'));
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
