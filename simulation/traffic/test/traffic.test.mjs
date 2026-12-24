import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildSummary, createPrng, parseTrafficConfig, pickOperation } from '../lib.js';

describe('sim-traffic config and deterministic workload', () => {
  it('enforces hard cap of 30 RPS and validates bounds', () => {
    const capped = parseTrafficConfig({
      TARGET_RPS: '99',
      DURATION_SECONDS: '120',
      WARMUP_SECONDS: '10',
      SEED: '42',
      SIM_GATEWAY_URL: 'http://127.0.0.1:4100/'
    });

    assert.equal(capped.targetRps, 30);
    assert.equal(capped.rpsCapped, true);
    assert.equal(capped.durationSeconds, 120);
    assert.equal(capped.warmupSeconds, 10);
    assert.equal(capped.seed, 42);
    assert.equal(capped.gatewayUrl, 'http://127.0.0.1:4100');

    const floor = parseTrafficConfig({ TARGET_RPS: '0', DURATION_SECONDS: '1' });
    assert.equal(floor.targetRps, 1);
    assert.equal(floor.durationSeconds, 10);
  });

  it('produces identical operation sequences for identical seeds', () => {
    const r1 = createPrng(42);
    const r2 = createPrng(42);
    const seq1 = Array.from({ length: 20 }, () => pickOperation(r1()));
    const seq2 = Array.from({ length: 20 }, () => pickOperation(r2()));
    assert.deepEqual(seq1, seq2);
  });

  it('follows 55% browse, 15% auth, 25% checkout, 5% order_lookup mix', () => {
    const rand = createPrng(12345);
    const counts = { browse: 0, auth: 0, checkout: 0, order_lookup: 0 };
    const total = 10_000;
    for (let i = 0; i < total; i++) {
      counts[pickOperation(rand())]++;
    }
    assert.ok(Math.abs(counts.browse / total - 0.55) < 0.02);
    assert.ok(Math.abs(counts.auth / total - 0.15) < 0.02);
    assert.ok(Math.abs(counts.checkout / total - 0.25) < 0.02);
    assert.ok(Math.abs(counts.order_lookup / total - 0.05) < 0.02);
  });

  it('formats measured summary with completed count, status histogram, and p95 latency', () => {
    const cfg = parseTrafficConfig({ SEED: '7', TARGET_RPS: '15', DURATION_SECONDS: '30', WARMUP_SECONDS: '5' });
    const summary = buildSummary(
      {
        metrics: {
          http_reqs: { values: { count: 450 } },
          http_req_duration: { values: { 'p(95)': 42.7568 } },
          status_200: { values: { count: 320 } },
          status_201: { values: { count: 100 } },
          status_502: { values: { count: 30 } }
        }
      },
      cfg
    );

    assert.deepEqual(summary, {
      seed: 7,
      target_rps: 15,
      duration_seconds: 30,
      warmup_seconds: 5,
      completed_count: 450,
      status_histogram: { '200': 320, '201': 100, '502': 30 },
      p95_latency_ms: 42.757
    });
  });
});
