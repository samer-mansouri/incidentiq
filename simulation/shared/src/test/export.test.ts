import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { createLogger, exportPauseMs, flushLogs, postTelemetry } from '../index.js';

describe('telemetry export', () => {
  const bodies: Array<{ resourceLogs: Array<{ scopeLogs: Array<{ logRecords: unknown[] }> }> }> = [];
  let open = 0;
  let mostOpen = 0;
  let server: http.Server;
  let base: string;

  before(async () => {
    server = http.createServer((req, res) => {
      open += 1;
      mostOpen = Math.max(mostOpen, open);
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () =>
        setTimeout(() => {
          open -= 1;
          bodies.push(JSON.parse(raw));
          res.end('{}');
        }, 20)
      );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => {
    server.close();
    delete process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT;
  });

  it('sends log lines together and loses none', async (t) => {
    t.mock.method(process.stdout, 'write', () => true);
    process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT = base;
    const logger = createLogger('sim-batch');
    for (let i = 0; i < 250; i++) logger.info(`line ${i}`);
    await flushLogs();
    const sizes = bodies.map((b) => b.resourceLogs[0]!.scopeLogs[0]!.logRecords.length);
    assert.deepEqual(sizes, [200, 50]);
  });

  it('keeps one request open per collector', async () => {
    mostOpen = 0;
    const sent = await Promise.all(
      ['/v1/logs', '/v1/traces', '/v1/logs', '/v1/traces'].map((path) => postTelemetry(base + path, {}))
    );
    assert.deepEqual(sent, [true, true, true, true]);
    assert.equal(mostOpen, 1);
  });

  it('pauses after a failure instead of trying the collector for every line', async (t) => {
    const url = 'http://collector.invalid/v1/logs';
    const attempts = t.mock.method(globalThis, 'fetch', async () => {
      throw new TypeError('fetch failed');
    });
    const results = await Promise.all(Array.from({ length: 50 }, () => postTelemetry(url, {})));
    assert.ok(results.every((r) => r === false));
    assert.equal(attempts.mock.callCount(), 1);
    assert.ok(exportPauseMs(url) > 10_000);
    assert.equal(exportPauseMs(base), 0);
  });
});
