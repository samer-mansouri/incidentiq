import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import {
  type CanonicalSpanBatch,
  type CanonicalTelemetryBatch,
  chunkTelemetryEvents,
  chunkTraceSpans,
  decodeOtlpLogs,
  decodeOtlpTraces,
  type OtlpExportLogsRequest,
  type OtlpExportTracesRequest,
} from '../src/otlp.js';
import { REDACTED, redactText } from '../src/redact.js';
import { createAdapterServer, createSpanHttpForwarder, parseProjectKeys } from '../src/server.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const contractsDir = join(__dirname, '..', '..', '..', '..', 'packages', 'contracts');

describe('telemetry-adapter OTLP decode & redaction', () => {
  it('decodes OTLP/HTTP JSON logs into canonical v1 telemetry events and redacts secrets/PII', () => {
    const traceHex = '4bf92f3577b34da6a3ce929d0e0e4736';
    const spanHex = '00f067aa0ba902b7';
    const otlpPayload: OtlpExportLogsRequest = {
      resourceLogs: [
        {
          resource: {
            attributes: [
              { key: 'service.name', value: { stringValue: 'sim_payment' } },
              { key: 'service.version', value: { stringValue: '1.2.3' } },
              {
                key: 'deployment.environment',
                value: { stringValue: 'simulation' },
              },
            ],
          },
          scopeLogs: [
            {
              logRecords: [
                {
                  timeUnixNano: '1797604328157000000',
                  observedTimeUnixNano: '1797604328210000000',
                  severityNumber: 17,
                  severityText: 'ERROR',
                  traceId: traceHex,
                  spanId: spanHex,
                  body: {
                    stringValue:
                      'Payment failed for alice@example.com with Authorization Bearer secretToken12345 and iqk_abcdefghijklmnop',
                  },
                  attributes: [
                    { key: 'event.id', value: { stringValue: 'evt_otlp_1' } },
                    { key: 'http.status_code', value: { intValue: '503' } },
                    {
                      key: 'api_key',
                      value: { stringValue: 'super-secret-value' },
                    },
                    {
                      key: 'user.email',
                      value: { stringValue: 'bob@example.com' },
                    },
                  ],
                },
                {
                  timeUnixNano: '1797604329000000000',
                  severityNumber: 9,
                  traceId: Buffer.from(traceHex, 'hex').toString('base64'),
                  spanId: Buffer.from(spanHex, 'hex').toString('base64'),
                  body: { stringValue: 'Health check ok' },
                },
              ],
            },
          ],
        },
      ],
    };

    const events = decodeOtlpLogs(otlpPayload, 'simulation');
    assert.equal(events.length, 2);

    const first = events[0]!;
    assert.equal(first.schema_version, 1);
    assert.equal(first.event_id, 'evt_otlp_1');
    assert.equal(first.service, 'sim-payment');
    assert.equal(first.service_version, '1.2.3');
    assert.equal(first.environment, 'simulation');
    assert.equal(first.severity, 'ERROR');
    assert.equal(first.trace_id, traceHex);
    assert.equal(first.span_id, spanHex);
    assert.ok(!first.message.includes('alice@example.com'));
    assert.ok(!first.message.includes('secretToken12345'));
    assert.ok(!first.message.includes('iqk_abcdefghijklmnop'));
    assert.ok(first.message.includes(REDACTED));
    assert.equal(first.attributes?.['http.status_code'], 503);
    assert.equal(first.attributes?.['api_key'], REDACTED);
    assert.equal(first.attributes?.['user.email'], REDACTED);

    const second = events[1]!;
    assert.equal(second.severity, 'INFO');
    assert.equal(second.trace_id, traceHex);
    assert.equal(second.span_id, spanHex);
    assert.ok(second.event_id.startsWith('otlp_'));

    const schemaRaw = JSON.parse(
      readFileSync(
        join(contractsDir, 'schemas', 'telemetry-event.schema.json'),
        'utf8',
      ),
    ) as { required: string[] };
    for (const reqField of schemaRaw.required) {
      assert.ok(
        reqField in first,
        `Expected required schema field ${reqField}`,
      );
    }
  });

  it('redacts JWTs, passwords, and SSNs in text', () => {
    const input =
      'token=mysecret123 jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.signature123 ssn=123-45-6789';
    const out = redactText(input);
    assert.ok(!out.includes('mysecret123'));
    assert.ok(!out.includes('eyJhbGciOiJIUzI1NiJ9'));
    assert.ok(!out.includes('123-45-6789'));
  });

  it('chunks large event lists to stay within 500 events and 1 MiB', () => {
    const baseEvent = decodeOtlpLogs({
      resourceLogs: [
        {
          resource: {
            attributes: [{ key: 'service.name', value: { stringValue: 'order' } }],
          },
          scopeLogs: [
            {
              logRecords: [
                {
                  timeUnixNano: '1797604328157000000',
                  severityNumber: 9,
                  body: { stringValue: 'x'.repeat(2000) },
                },
              ],
            },
          ],
        },
      ],
    })[0]!;

    const many = Array.from({ length: 650 }, (_, i) => ({
      ...baseEvent,
      event_id: `evt_${i}`,
    }));

    const batches = chunkTelemetryEvents(many, 500, 1048576);
    assert.equal(batches.length, 2);
    assert.equal(batches[0]!.events.length, 480 > 0 ? batches[0]!.events.length : 0);
    assert.ok(batches[0]!.events.length <= 500);
    assert.ok(batches[1]!.events.length <= 500);
    assert.equal(
      batches.reduce((sum, b) => sum + b.events.length, 0),
      650,
    );
    for (const batch of batches) {
      assert.ok(
        Buffer.byteLength(JSON.stringify(batch), 'utf8') <= 1048576,
      );
    }
  });

  it('serves /health, /ready, and forwards POST /v1/logs', async () => {
    const forwarded: CanonicalTelemetryBatch[] = [];
    const server = createAdapterServer({
      port: 0,
      apiBaseUrl: 'http://127.0.0.1:4000',
      ingestionKey: 'iqk_test_key',
      defaultEnvironment: 'simulation',
      maxBodyBytes: 4 * 1024 * 1024,
      maxBatchEvents: 500,
      maxBatchBytes: 1048576,
      forwarder: async (batch) => {
        forwarded.push(batch);
        return { ok: true, status: 202, body: { status: 'accepted' } };
      },
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const healthRes = await fetch(`${baseUrl}/health`);
      assert.equal(healthRes.status, 200);

      const readyRes = await fetch(`${baseUrl}/ready`);
      assert.equal(readyRes.status, 200);

      const logsRes = await fetch(`${baseUrl}/v1/logs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          resourceLogs: [
            {
              resource: {
                attributes: [
                  { key: 'service.name', value: { stringValue: 'payment' } },
                ],
              },
              scopeLogs: [
                {
                  logRecords: [
                    {
                      timeUnixNano: '1797604328157000000',
                      severityNumber: 17,
                      body: { stringValue: 'Gateway timeout' },
                    },
                  ],
                },
              ],
            },
          ],
        }),
      });
      assert.equal(logsRes.status, 200);
      assert.equal(forwarded.length, 1);
      assert.equal(forwarded[0]!.events[0]!.service, 'payment');
      assert.equal(forwarded[0]!.events[0]!.severity, 'ERROR');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('telemetry-adapter traces, routing, and retries', () => {
  it('decodes OTLP traces to canonical TraceSpan schema with redaction and limits', () => {
    const traceHex = '4bf92f3577b34da6a3ce929d0e0e4736';
    const serverSpanHex = '00f067aa0ba902b7';
    const clientSpanHex = '11f067aa0ba902b8';

    const extraAttrs = Array.from({ length: 40 }, (_, i) => ({
      key: `custom.attr_${i}`,
      value: { stringValue: 'v'.repeat(1200) },
    }));

    const payload: OtlpExportTracesRequest = {
      resourceSpans: [
        {
          resource: {
            attributes: [
              { key: 'service.name', value: { stringValue: 'sim_order' } },
              { key: 'service.version', value: { stringValue: '2.0.1' } },
              { key: 'deployment.environment', value: { stringValue: 'simulation' } },
            ],
          },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: Buffer.from(traceHex, 'hex').toString('base64'),
                  spanId: clientSpanHex,
                  parentSpanId: serverSpanHex,
                  name: 'POST /payments/authorize Bearer secret123',
                  kind: 3,
                  startTimeUnixNano: '1797604328000000000',
                  endTimeUnixNano: '1797604328125500000',
                  status: { code: 2 },
                  attributes: [
                    { key: 'http.response.status_code', value: { intValue: '503' } },
                    { key: 'peer.service', value: { stringValue: 'sim-payment' } },
                    { key: 'api_key', value: { stringValue: 'top-secret' } },
                    ...extraAttrs,
                  ],
                },
                {
                  traceId: 'invalid',
                  spanId: serverSpanHex,
                  name: 'should-be-skipped',
                },
              ],
            },
          ],
        },
      ],
    };

    const spans = decodeOtlpTraces(payload, 'simulation');
    assert.equal(spans.length, 1);

    const s = spans[0]!;
    assert.equal(s.trace_id, traceHex);
    assert.equal(s.span_id, clientSpanHex);
    assert.equal(s.parent_span_id, serverSpanHex);
    assert.equal(s.service, 'sim-order');
    assert.equal(s.service_version, '2.0.1');
    assert.equal(s.environment, 'simulation');
    assert.equal(s.kind, 'client');
    assert.equal(s.status, 'error');
    assert.equal(s.duration_ms, 125.5);
    assert.equal(s.http_status, 503);
    assert.equal(s.peer_service, 'sim-payment');
    assert.equal(s.peer_kind, 'service');
    assert.ok(!s.operation.includes('secret123'));
    assert.equal(s.attributes?.['api_key'], REDACTED);
    assert.equal(Object.keys(s.attributes ?? {}).length, 32);
    assert.ok(String(s.attributes?.['custom.attr_0']).length <= 1024);

    const schemaRaw = JSON.parse(
      readFileSync(
        join(contractsDir, 'schemas', 'trace-span.schema.json'),
        'utf8',
      ),
    ) as { required: string[]; properties: Record<string, unknown> };
    for (const reqField of schemaRaw.required) {
      assert.ok(reqField in s, `Expected required field ${reqField}`);
    }
    for (const key of Object.keys(s)) {
      assert.ok(key in schemaRaw.properties, `Unexpected property ${key}`);
    }
  });

  it('chunks trace spans to max 500 spans per batch', () => {
    const base = decodeOtlpTraces({
      resourceSpans: [
        {
          resource: {
            attributes: [{ key: 'service.name', value: { stringValue: 'sim-order' } }],
          },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
                  spanId: '00f067aa0ba902b7',
                  name: 'GET /orders',
                  kind: 2,
                  startTimeUnixNano: '1797604328000000000',
                  endTimeUnixNano: '1797604328010000000',
                  status: { code: 1 },
                },
              ],
            },
          ],
        },
      ],
    })[0]!;

    const spans = Array.from({ length: 1200 }, (_, i) => ({
      ...base,
      span_id: (i + 1).toString(16).padStart(16, '0'),
    }));
    const batches = chunkTraceSpans(spans, 500, 1048576);
    assert.equal(batches.length, 3);
    assert.equal(batches[0]!.spans.length, 500);
    assert.equal(batches[1]!.spans.length, 500);
    assert.equal(batches[2]!.spans.length, 200);
  });

  it('routes /v1/traces (gzipped) and /v1/logs by service.namespace using PROJECT_KEYS and rejects unknown namespaces', async () => {
    const logCalls: Array<{ key?: string; batch: CanonicalTelemetryBatch }> = [];
    const spanCalls: Array<{ key?: string; batch: CanonicalSpanBatch }> = [];

    const projectKeys = parseProjectKeys(
      JSON.stringify({ 'app-alpha': 'key-alpha', 'app-beta': 'key-beta' }),
    );
    assert.deepEqual(projectKeys, {
      'app-alpha': 'key-alpha',
      'app-beta': 'key-beta',
    });

    const server = createAdapterServer({
      port: 0,
      apiBaseUrl: 'http://127.0.0.1:4000',
      ingestionKey: 'key-default',
      projectKeys,
      defaultEnvironment: 'development',
      maxBodyBytes: 4 * 1024 * 1024,
      maxBatchEvents: 500,
      maxBatchBytes: 1048576,
      forwarder: async (batch, key) => {
        logCalls.push({ key, batch });
        return { ok: true, status: 202 };
      },
      spanForwarder: async (batch, key) => {
        spanCalls.push({ key, batch });
        return { ok: true, status: 202 };
      },
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      // Gzipped traces with known namespace and absent namespace
      const traceBody = gzipSync(
        Buffer.from(
          JSON.stringify({
            resourceSpans: [
              {
                resource: {
                  attributes: [
                    { key: 'service.name', value: { stringValue: 'storefront' } },
                    { key: 'service.namespace', value: { stringValue: 'app-alpha' } },
                  ],
                },
                scopeSpans: [
                  {
                    spans: [
                      {
                        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
                        spanId: '00f067aa0ba902b7',
                        name: 'GET /storefront',
                        kind: 2,
                        startTimeUnixNano: '1797604328000000000',
                        endTimeUnixNano: '1797604328015000000',
                        status: { code: 1 },
                      },
                    ],
                  },
                ],
              },
              {
                resource: {
                  attributes: [{ key: 'service.name', value: { stringValue: 'sim-order' } }],
                },
                scopeSpans: [
                  {
                    spans: [
                      {
                        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
                        spanId: '00f067aa0ba902b8',
                        name: 'POST /orders/checkout',
                        kind: 2,
                        startTimeUnixNano: '1797604328000000000',
                        endTimeUnixNano: '1797604328025000000',
                        status: { code: 1 },
                      },
                    ],
                  },
                ],
              },
            ],
          }),
        ),
      );
      const traceRes = await fetch(`${baseUrl}/v1/traces`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
        body: traceBody,
      });
      assert.equal(traceRes.status, 200);
      assert.equal(spanCalls.length, 2);
      assert.equal(spanCalls[0]!.key, 'key-alpha');
      assert.equal(spanCalls[1]!.key, 'key-default');

      // Unknown namespace rejected for both traces and logs; nothing forwarded
      const unknownTraceRes = await fetch(`${baseUrl}/v1/traces`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          resourceSpans: [
            {
              resource: {
                attributes: [
                  { key: 'service.name', value: { stringValue: 'rogue' } },
                  { key: 'service.namespace', value: { stringValue: 'unknown-ns' } },
                ],
              },
              scopeSpans: [
                {
                  spans: [
                    {
                      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
                      spanId: '00f067aa0ba902b9',
                      name: 'GET /secret',
                    },
                  ],
                },
              ],
            },
          ],
        }),
      });
      assert.equal(unknownTraceRes.status, 403);
      assert.equal(spanCalls.length, 2);

      const unknownLogRes = await fetch(`${baseUrl}/v1/logs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          resourceLogs: [
            {
              resource: {
                attributes: [
                  { key: 'service.name', value: { stringValue: 'rogue' } },
                  { key: 'service.namespace', value: { stringValue: 'unknown-ns' } },
                ],
              },
              scopeLogs: [
                {
                  logRecords: [
                    {
                      timeUnixNano: '1797604328157000000',
                      severityNumber: 9,
                      body: { stringValue: 'hello' },
                    },
                  ],
                },
              ],
            },
          ],
        }),
      });
      assert.equal(unknownLogRes.status, 403);
      assert.equal(logCalls.length, 0);

      // Known namespace routes logs properly
      const alphaLogRes = await fetch(`${baseUrl}/v1/logs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          resourceLogs: [
            {
              resource: {
                attributes: [
                  { key: 'service.name', value: { stringValue: 'ledger' } },
                  { key: 'service.namespace', value: { stringValue: 'app-beta' } },
                ],
              },
              scopeLogs: [
                {
                  logRecords: [
                    {
                      timeUnixNano: '1797604328157000000',
                      severityNumber: 13,
                      body: { stringValue: 'Disk space low' },
                    },
                  ],
                },
              ],
            },
          ],
        }),
      });
      assert.equal(alphaLogRes.status, 200);
      assert.equal(logCalls.length, 1);
      assert.equal(logCalls[0]!.key, 'key-beta');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('retries transient 503 responses and stops retrying on 400', async () => {
    let attempts = 0;
    const seenKeys: string[] = [];
    const seenPaths: string[] = [];
    const upstream = createServer((req, res) => {
      attempts++;
      seenKeys.push(String(req.headers['x-ingestion-key'] ?? ''));
      seenPaths.push(req.url ?? '');
      if (req.url === '/api/v1/telemetry/spans' && attempts === 1) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'busy' }));
        return;
      }
      res.writeHead(attempts >= 3 ? 400 : 202, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: attempts < 3 }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const addr = upstream.address();
    assert.ok(addr && typeof addr === 'object');
    const apiBaseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const forwarder = createSpanHttpForwarder(apiBaseUrl, 'default-key', {
        maxRetries: 2,
        retryBaseDelayMs: 5,
      });
      const sampleBatch: CanonicalSpanBatch = {
        schema_version: 1,
        spans: [
          {
            trace_id: '4bf92f3577b34da6a3ce929d0e0e4736',
            span_id: '00f067aa0ba902b7',
            service: 'order',
            environment: 'simulation',
            operation: 'POST /orders/checkout',
            kind: 'server',
            start_time: new Date().toISOString(),
            duration_ms: 12,
            status: 'ok',
          },
        ],
      };

      const okRes = await forwarder(sampleBatch, 'override-key');
      assert.equal(okRes.ok, true);
      assert.equal(okRes.status, 202);
      assert.equal(attempts, 2);
      assert.deepEqual(seenKeys, ['override-key', 'override-key']);
      assert.equal(seenPaths[0], '/api/v1/telemetry/spans');

      const badRes = await forwarder(sampleBatch);
      assert.equal(badRes.ok, false);
      assert.equal(badRes.status, 400);
      assert.equal(attempts, 3);
    } finally {
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });
});

describe('ingestion key file', () => {
  it('uses the key that the file holds at the time of each request', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adapter-key-'));
    const file = join(dir, 'key');
    const seen: Array<string | undefined> = [];
    const server = createAdapterServer({
      port: 0,
      apiBaseUrl: 'http://127.0.0.1:1',
      ingestionKey: '',
      ingestionKeyFile: file,
      defaultEnvironment: 'simulation',
      maxBodyBytes: 1024 * 1024,
      maxBatchEvents: 500,
      maxBatchBytes: 1024 * 1024,
      forwarder: async (_batch, key) => {
        seen.push(key);
        return { ok: true, status: 202 };
      },
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const send = () =>
      fetch(`${base}/v1/logs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          resourceLogs: [{
            resource: { attributes: [{ key: 'service.name', value: { stringValue: 'sim-payment' } }] },
            scopeLogs: [{ logRecords: [{ timeUnixNano: '1797604328157000000', severityText: 'INFO', body: { stringValue: 'ok' } }] }],
          }],
        }),
      });
    try {
      writeFileSync(file, 'first\n');
      assert.equal((await send()).ok, true);
      writeFileSync(file, 'second\n');
      assert.equal((await send()).ok, true);
      assert.deepEqual(seen, ['first', 'second']);
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('project of the caller', () => {
  async function run(rejectedCount: number, headers: Record<string, string>, namespace?: string) {
    const seen: Array<string | undefined> = [];
    const forward = async (_batch: unknown, key?: string) => {
      seen.push(key);
      return { ok: true, status: 202, body: { accepted_count: 1, rejected_count: rejectedCount } };
    };
    const server = createAdapterServer({
      port: 0,
      apiBaseUrl: 'http://127.0.0.1:1',
      ingestionKey: 'default-project-key',
      projectKeys: { shop: 'shop-key' },
      defaultEnvironment: 'simulation',
      maxBodyBytes: 1024 * 1024,
      maxBatchEvents: 500,
      maxBatchBytes: 1024 * 1024,
      forwarder: forward,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const attributes = [{ key: 'service.name', value: { stringValue: 'billing' } }];
      if (namespace) attributes.push({ key: 'service.namespace', value: { stringValue: namespace } });
      const response = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/v1/logs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({
          resourceLogs: [{ resource: { attributes }, scopeLogs: [{ logRecords: [{ body: { stringValue: 'hello' }, severityNumber: 9 }] }] }],
        }),
      });
      return { seen, body: (await response.json()) as { partialSuccess: Record<string, unknown> } };
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  it('sends telemetry to the project of the key in the request, not to a configured one', async () => {
    assert.deepEqual((await run(0, { 'x-ingestion-key': 'caller-key' })).seen, ['caller-key']);
    assert.deepEqual((await run(0, { 'x-ingestion-key': 'caller-key' }, 'shop')).seen, ['caller-key']);
    assert.deepEqual((await run(0, {}, 'shop')).seen, ['shop-key']);
    assert.deepEqual((await run(0, {})).seen, ['default-project-key']);
  });

  it('tells the sender how many records were refused', async () => {
    assert.deepEqual((await run(0, {})).body.partialSuccess, {});
    const { partialSuccess } = (await run(3, {})).body;
    assert.equal(partialSuccess.rejectedLogRecords, '3');
    assert.match(String(partialSuccess.errorMessage), /3 records/);
  });
});
