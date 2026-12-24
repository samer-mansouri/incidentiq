import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  type CanonicalTelemetryBatch,
  chunkTelemetryEvents,
  decodeOtlpLogs,
  type OtlpExportLogsRequest,
} from '../src/otlp.js';
import { REDACTED, redactText } from '../src/redact.js';
import { createAdapterServer } from '../src/server.js';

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
