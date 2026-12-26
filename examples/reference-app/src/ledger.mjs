import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTelemetryClient, extractTraceContext } from './telemetry.mjs';

const INITIAL_DATA = {
  accounts: {
    'acct-1': { balance_cents: 125000, currency: 'USD' },
    'acct-2': { balance_cents: 48000, currency: 'USD' },
    'acct-3': { balance_cents: 92000, currency: 'USD' }
  },
  entries: []
};

function ensureDataFile(filePath) {
  if (!existsSync(filePath)) {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, JSON.stringify(INITIAL_DATA, null, 2), 'utf8');
  }
}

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

export function createLedgerServer(options = {}) {
  const dataFile = resolve(options.dataFile ?? process.env.LEDGER_DATA_FILE ?? './data/ledger.json');
  const toggleFile = options.toggleFile ?? process.env.LEDGER_FAULT_FILE ?? '';
  const dataFileMode = options.dataFileMode ?? process.env.LEDGER_DATA_FILE_MODE ?? 'normal';
  const telemetry =
    options.telemetry ??
    createTelemetryClient({
      serviceName: 'ledger',
      serviceNamespace: options.serviceNamespace ?? process.env.SERVICE_NAMESPACE,
      environment: options.environment ?? process.env.DEPLOYMENT_ENVIRONMENT,
      serviceVersion: options.serviceVersion ?? process.env.SERVICE_VERSION,
      otlpEndpoint: options.otlpEndpoint ?? process.env.OTEL_EXPORTER_OTLP_ENDPOINT,
      stdout: options.stdout ?? process.stdout
    });

  ensureDataFile(dataFile);

  function resolveActiveDataFile() {
    if (dataFileMode === 'missing') {
      return join(dirname(dataFile), '.unavailable', 'ledger.json');
    }
    if (toggleFile && existsSync(toggleFile)) {
      return join(dirname(dataFile), '.unavailable', 'ledger.json');
    }
    return dataFile;
  }

  const server = http.createServer(async (req, res) => {
    const traceCtx = extractTraceContext(req.headers);
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const method = req.method ?? 'GET';

    if (method === 'GET' && url.pathname === '/health') {
      sendJson(res, 200, { status: 'ok', service: 'ledger' }, traceCtx);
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
      if (method === 'GET' && url.pathname === '/ledger/balance') {
        const account = url.searchParams.get('account') ?? 'acct-1';
        const activePath = resolveActiveDataFile();
        const raw = await readFile(activePath, 'utf8');
        const state = JSON.parse(raw);
        const record = state.accounts[account];
        if (!record) {
          recordServer(404);
          sendJson(res, 404, { error: 'account_not_found', account }, traceCtx);
          return;
        }
        recordServer(200);
        telemetry.info('Ledger balance read', traceCtx, {
          account,
          duration_ms: Math.round(timer.durationMs() * 100) / 100
        });
        sendJson(res, 200, { account, ...record }, traceCtx);
        return;
      }

      if (method === 'POST' && url.pathname === '/ledger/entries') {
        const body = await readJsonBody(req);
        const account = typeof body.account === 'string' ? body.account : 'acct-1';
        const amountCents = Number(body.amount_cents ?? 0);
        if (!Number.isInteger(amountCents) || amountCents <= 0) {
          recordServer(400);
          sendJson(res, 400, { error: 'invalid_amount' }, traceCtx);
          return;
        }
        const activePath = resolveActiveDataFile();
        const raw = await readFile(activePath, 'utf8');
        const state = JSON.parse(raw);
        if (!state.accounts[account]) {
          state.accounts[account] = { balance_cents: 0, currency: 'USD' };
        }
        state.accounts[account].balance_cents += amountCents;
        const entry = {
          id: `ent_${Date.now()}_${state.entries.length + 1}`,
          account,
          amount_cents: amountCents,
          created_at: new Date().toISOString()
        };
        state.entries.push(entry);
        if (state.entries.length > 200) {
          state.entries.splice(0, state.entries.length - 200);
        }
        await writeFile(activePath, JSON.stringify(state, null, 2), 'utf8');

        recordServer(201);
        telemetry.info('Ledger entry recorded', traceCtx, {
          account,
          amount_cents: amountCents,
          duration_ms: Math.round(timer.durationMs() * 100) / 100
        });
        sendJson(res, 201, { entry, balance_cents: state.accounts[account].balance_cents }, traceCtx);
        return;
      }

      recordServer(404);
      sendJson(res, 404, { error: 'not_found' }, traceCtx);
    } catch (err) {
      const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : 'IO_ERROR';
      recordServer(503, err);
      telemetry.error('Failed to open ledger data file', traceCtx, {
        error_code: code,
        duration_ms: Math.round(timer.durationMs() * 100) / 100
      });
      sendJson(
        res,
        503,
        { error: 'ledger_storage_unavailable', error_code: code },
        traceCtx
      );
    }
  });

  return { server, telemetry };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.LEDGER_PORT ?? process.env.PORT ?? 4301);
  const { server, telemetry } = createLedgerServer();
  server.listen(port, '0.0.0.0', () => {
    telemetry.info('ledger listening', null, { port });
  });
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      server.close(() => {
        void telemetry.flush().finally(() => process.exit(0));
      });
    });
  }
}
