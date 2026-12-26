import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createLedgerServer } from '../src/ledger.mjs';
import { createStorefrontServer } from '../src/storefront.mjs';
import { runWorkload } from '../workload.mjs';

describe('reference-app integration', () => {
  const receivedLogs = [];
  const receivedTraces = [];
  let collector;
  let collectorUrl;
  let ledgerApp;
  let storefrontApp;
  let storefrontUrl;
  let tempDir;
  let toggleFile;

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'ref-app-'));
    toggleFile = join(tempDir, 'ledger.unavailable');

    collector = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (req.url === '/v1/logs') receivedLogs.push(body);
      if (req.url === '/v1/traces') receivedTraces.push(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    await new Promise((r) => collector.listen(0, '127.0.0.1', r));
    collectorUrl = `http://127.0.0.1:${collector.address().port}`;

    ledgerApp = createLedgerServer({
      dataFile: join(tempDir, 'ledger.json'),
      toggleFile,
      serviceNamespace: 'ref-ns',
      otlpEndpoint: collectorUrl,
      stdout: { write: () => true }
    });
    await new Promise((r) => ledgerApp.server.listen(0, '127.0.0.1', r));
    const ledgerUrl = `http://127.0.0.1:${ledgerApp.server.address().port}`;

    storefrontApp = createStorefrontServer({
      ledgerUrl,
      serviceNamespace: 'ref-ns',
      otlpEndpoint: collectorUrl,
      stdout: { write: () => true }
    });
    await new Promise((r) => storefrontApp.server.listen(0, '127.0.0.1', r));
    storefrontUrl = `http://127.0.0.1:${storefrontApp.server.address().port}`;
  });

  after(async () => {
    await new Promise((r) => storefrontApp.server.close(() => r()));
    await new Promise((r) => ledgerApp.server.close(() => r()));
    await new Promise((r) => collector.close(() => r()));
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('propagates traces and exports OTLP logs and spans with service.namespace', async () => {
    const rootTraceId = '11223344556677889900aabbccddeeff';
    const rootSpanId = '0123456789abcdef';

    const acctResp = await fetch(`${storefrontUrl}/storefront/account/acct-1`, {
      headers: { traceparent: `00-${rootTraceId}-${rootSpanId}-01` }
    });
    assert.equal(acctResp.status, 200);
    const acct = await acctResp.json();
    assert.equal(acct.balance_cents, 125000);

    const orderResp = await fetch(`${storefrontUrl}/storefront/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ account: 'acct-1', amount_cents: 500 })
    });
    assert.equal(orderResp.status, 201);
    const order = await orderResp.json();
    assert.equal(order.balance_cents, 125500);

    await Promise.all([storefrontApp.telemetry.flush(), ledgerApp.telemetry.flush()]);

    assert.ok(receivedLogs.length >= 1);
    assert.ok(receivedTraces.length >= 1);

    const allSpans = receivedTraces.flatMap((batch) =>
      batch.resourceSpans.flatMap((rs) => {
        const ns = rs.resource.attributes.find((a) => a.key === 'service.namespace')?.value?.stringValue;
        const svc = rs.resource.attributes.find((a) => a.key === 'service.name')?.value?.stringValue;
        return rs.scopeSpans.flatMap((ss) => ss.spans.map((span) => ({ ns, svc, span })));
      })
    );

    const sfServer = allSpans.find(
      (s) => s.svc === 'storefront' && s.span.kind === 2 && s.span.traceId === rootTraceId
    );
    const sfClient = allSpans.find(
      (s) => s.svc === 'storefront' && s.span.kind === 3 && s.span.traceId === rootTraceId
    );
    const ledgerServer = allSpans.find(
      (s) => s.svc === 'ledger' && s.span.kind === 2 && s.span.traceId === rootTraceId
    );

    assert.ok(sfServer && sfClient && ledgerServer);
    assert.equal(sfServer.ns, 'ref-ns');
    assert.equal(ledgerServer.ns, 'ref-ns');
    assert.equal(sfServer.span.parentSpanId, rootSpanId);
    assert.equal(sfClient.span.parentSpanId, sfServer.span.spanId);
    assert.equal(ledgerServer.span.parentSpanId, sfClient.span.spanId);
    assert.equal(
      sfClient.span.attributes.find((a) => a.key === 'peer.service')?.value?.stringValue,
      'ledger'
    );
  });

  it('fails genuinely when operator toggle is active and recovers when removed', async () => {
    writeFileSync(toggleFile, '1', 'utf8');
    const failedResp = await fetch(`${storefrontUrl}/storefront/account/acct-1`);
    assert.equal(failedResp.status, 502);

    rmSync(toggleFile, { force: true });
    const recoveredResp = await fetch(`${storefrontUrl}/storefront/account/acct-1`);
    assert.equal(recoveredResp.status, 200);
  });

  it('runs deterministic workload script', async () => {
    const summary = await runWorkload({ rps: 5, seconds: 1, url: storefrontUrl, seed: 42 });
    assert.equal(summary.total, 5);
    assert.equal(summary.ok, 5);
    assert.equal(summary.failed, 0);
    assert.equal(summary.seed, 42);
  });
});
