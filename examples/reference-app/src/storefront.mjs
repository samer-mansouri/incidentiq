import http from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createTelemetryClient,
  extractTraceContext,
  formatTraceparent,
  newSpanId
} from './telemetry.mjs';

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

function sendJson(res, statusCode, body, traceCtx) {
  res.writeHead(statusCode, {
    'content-type': 'application/json',
    ...(traceCtx ? { traceparent: traceCtx.traceparent } : {})
  });
  res.end(JSON.stringify(body));
}

export function createStorefrontServer(options = {}) {
  const ledgerUrl = (options.ledgerUrl ?? process.env.LEDGER_URL ?? 'http://127.0.0.1:4301').replace(/\/+$/, '');
  const telemetry =
    options.telemetry ??
    createTelemetryClient({
      serviceName: 'storefront',
      serviceNamespace: options.serviceNamespace ?? process.env.SERVICE_NAMESPACE,
      environment: options.environment ?? process.env.DEPLOYMENT_ENVIRONMENT,
      serviceVersion: options.serviceVersion ?? process.env.SERVICE_VERSION,
      otlpEndpoint: options.otlpEndpoint ?? process.env.OTEL_EXPORTER_OTLP_ENDPOINT,
      stdout: options.stdout ?? process.stdout
    });

  async function callLedger(path, method, traceCtx, body) {
    const clientSpanId = newSpanId();
    const timer = telemetry.startTimer();
    const targetUrl = `${ledgerUrl}${path}`;
    const headers = {
      traceparent: formatTraceparent(traceCtx.traceId, clientSpanId, traceCtx.traceFlags),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {})
    };
    try {
      const resp = await fetch(targetUrl, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(3000)
      });
      const data = await resp.json().catch(() => ({}));
      telemetry.recordSpan({
        traceId: traceCtx.traceId,
        spanId: clientSpanId,
        parentSpanId: traceCtx.spanId,
        name: `${method} ${path.split('?')[0]}`,
        kind: 'CLIENT',
        startTimeUnixNano: timer.startNanoStr(),
        endTimeUnixNano: timer.endNanoStr(),
        status: resp.status >= 500 ? 'ERROR' : 'OK',
        attributes: {
          'peer.service': 'ledger',
          'peer.kind': 'service',
          'http.request.method': method,
          'http.response.status_code': resp.status
        }
      });
      return { ok: resp.ok, status: resp.status, data };
    } catch (err) {
      telemetry.recordSpan({
        traceId: traceCtx.traceId,
        spanId: clientSpanId,
        parentSpanId: traceCtx.spanId,
        name: `${method} ${path.split('?')[0]}`,
        kind: 'CLIENT',
        startTimeUnixNano: timer.startNanoStr(),
        endTimeUnixNano: timer.endNanoStr(),
        status: 'ERROR',
        statusMessage: err instanceof Error ? err.message : String(err),
        attributes: {
          'peer.service': 'ledger',
          'peer.kind': 'service',
          'http.request.method': method,
          error_code: 'UPSTREAM_UNREACHABLE'
        }
      });
      throw err;
    }
  }

  const server = http.createServer(async (req, res) => {
    const traceCtx = extractTraceContext(req.headers);
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const method = req.method ?? 'GET';

    if (method === 'GET' && url.pathname === '/health') {
      sendJson(res, 200, { status: 'ok', service: 'storefront' }, traceCtx);
      return;
    }

    const timer = telemetry.startTimer();
    const recordServer = (statusCode, err) => {
      telemetry.recordSpan({
        traceId: traceCtx.traceId,
        spanId: traceCtx.spanId,
        parentSpanId: traceCtx.parentSpanId,
        name: `${method} ${url.pathname}`,
        kind: 'SERVER',
        startTimeUnixNano: timer.startNanoStr(),
        endTimeUnixNano: timer.endNanoStr(),
        status: statusCode >= 500 || err ? 'ERROR' : 'OK',
        ...(err ? { statusMessage: err.message } : {}),
        attributes: {
          'http.request.method': method,
          'url.path': url.pathname,
          'http.response.status_code': statusCode
        }
      });
    };

    try {
      if (method === 'GET' && url.pathname.startsWith('/storefront/account/')) {
        const account = decodeURIComponent(url.pathname.slice('/storefront/account/'.length));
        const upstream = await callLedger(
          `/ledger/balance?account=${encodeURIComponent(account)}`,
          'GET',
          traceCtx
        );
        const status = upstream.ok ? 200 : upstream.status === 404 ? 404 : 502;
        recordServer(status);
        telemetry.log(
          status >= 500 ? 'WARN' : 'INFO',
          status >= 500 ? 'Ledger balance lookup failed' : 'Account summary served',
          traceCtx,
          {
            account,
            upstream_status: upstream.status,
            duration_ms: Math.round(timer.durationMs() * 100) / 100
          }
        );
        sendJson(res, status, upstream.ok ? upstream.data : { error: 'ledger_unavailable' }, traceCtx);
        return;
      }

      if (method === 'POST' && url.pathname === '/storefront/orders') {
        const body = await readJsonBody(req);
        const account = typeof body.account === 'string' ? body.account : 'acct-1';
        const amountCents = Number(body.amount_cents ?? 1000);
        const upstream = await callLedger('/ledger/entries', 'POST', traceCtx, {
          account,
          amount_cents: amountCents
        });
        const status = upstream.ok ? 201 : upstream.status >= 400 && upstream.status < 500 ? upstream.status : 502;
        recordServer(status);
        telemetry.log(
          status >= 500 ? 'WARN' : 'INFO',
          status >= 500 ? 'Storefront order failed: ledger error' : 'Storefront order created',
          traceCtx,
          {
            account,
            upstream_status: upstream.status,
            duration_ms: Math.round(timer.durationMs() * 100) / 100
          }
        );
        sendJson(
          res,
          status,
          upstream.ok ? { status: 'recorded', ...upstream.data } : { error: 'ledger_unavailable' },
          traceCtx
        );
        return;
      }

      recordServer(404);
      sendJson(res, 404, { error: 'not_found' }, traceCtx);
    } catch (err) {
      recordServer(502, err);
      telemetry.error('Storefront upstream request failed', traceCtx, {
        duration_ms: Math.round(timer.durationMs() * 100) / 100
      });
      sendJson(res, 502, { error: 'bad_gateway' }, traceCtx);
    }
  });

  return { server, telemetry };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.STOREFRONT_PORT ?? process.env.PORT ?? 4300);
  const { server, telemetry } = createStorefrontServer();
  server.listen(port, '0.0.0.0', () => {
    telemetry.info('storefront listening', null, { port });
  });
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      server.close(() => {
        void telemetry.flush().finally(() => process.exit(0));
      });
    });
  }
}
