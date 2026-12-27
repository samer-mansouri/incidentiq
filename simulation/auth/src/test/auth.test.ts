import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import net, { type AddressInfo } from 'node:net';
import {
  createInMemorySimDb,
  createLogger,
  createSpanRecorder,
  DEMO_USERS,
  httpJson,
  seedSimulationData,
  type OtlpExportTracesRequest
} from '@incidentiq/sim-shared';
import { createAuthServer } from '../app.js';

describe('sim-auth HTTP service', () => {
  const logLines: string[] = [];
  const exportedTraces: OtlpExportTracesRequest[] = [];
  const db = createInMemorySimDb();
  const logger = createLogger('sim-auth', {
    stream: {
      write: (chunk: string) => {
        logLines.push(chunk);
        return true;
      }
    }
  });
  const spanRecorder = createSpanRecorder({
    serviceName: 'sim-auth',
    maxBatchSize: 100,
    flushIntervalMs: 60_000,
    exporter: async (payload) => {
      exportedTraces.push(payload);
    }
  });
  const server = createAuthServer({ db, logger, spanRecorder });
  let baseUrl = '';

  before(async () => {
    await seedSimulationData(db);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('responds on /health and /ready', async () => {
    const health = await httpJson<{ status: string; service: string }>(`${baseUrl}/health`);
    assert.equal(health.status, 200);
    assert.equal(health.data.status, 'ok');
    assert.equal(health.data.service, 'sim-auth');

    const ready = await httpJson<{ status: string }>(`${baseUrl}/ready`);
    assert.equal(ready.status, 200);
    assert.equal(ready.data.status, 'ready');
  });

  it('logs in demo user and verifies session token', async () => {
    const login = await httpJson<{ token: string; user: { id: string; email: string } }>(
      `${baseUrl}/auth/login`,
      {
        method: 'POST',
        body: { email: DEMO_USERS[0]!.email }
      }
    );
    assert.equal(login.status, 200);
    assert.ok(login.data.token.length >= 32);
    assert.equal(login.data.user.email, DEMO_USERS[0]!.email);

    const verify = await httpJson<{ valid: boolean; user: { email: string } }>(
      `${baseUrl}/auth/verify`,
      {
        headers: { authorization: `Bearer ${login.data.token}` }
      }
    );
    assert.equal(verify.status, 200);
    assert.equal(verify.data.valid, true);
    assert.equal(verify.data.user.email, DEMO_USERS[0]!.email);
  });

  it('rejects unknown users and invalid tokens with 401', async () => {
    const badLogin = await httpJson(`${baseUrl}/auth/login`, {
      method: 'POST',
      body: { email: 'nobody@example.invalid' }
    });
    assert.equal(badLogin.status, 401);

    const badVerify = await httpJson(`${baseUrl}/auth/verify`, {
      headers: { authorization: 'Bearer invalid-token' }
    });
    assert.equal(badVerify.status, 401);
  });

  it('supports S05 cache_unavailable fault with fallback latency, optional failure, and reset', async () => {
    const login = await httpJson<{ token: string }>(`${baseUrl}/auth/login`, {
      method: 'POST',
      body: { email: DEMO_USERS[0]!.email }
    });
    assert.equal(login.status, 200);

    // Enable S05 cache_unavailable with fallback latency
    const faultOn = await httpJson<{ active: boolean; mode: string }>(`${baseUrl}/internal/fault`, {
      method: 'POST',
      body: { mode: 'cache_unavailable', fallback_latency_ms: 80, duration_seconds: 30 }
    });
    assert.equal(faultOn.status, 200);
    assert.equal(faultOn.data.active, true);
    assert.equal(faultOn.data.mode, 'cache_unavailable');

    const t0 = Date.now();
    const fallbackVerify = await httpJson<{ valid: boolean }>(`${baseUrl}/auth/verify`, {
      headers: { authorization: `Bearer ${login.data.token}` }
    });
    assert.equal(fallbackVerify.status, 200);
    assert.equal(fallbackVerify.data.valid, true);
    assert.ok(Date.now() - t0 >= 70);

    // A login still works, and reports that its session could not be cached
    const during = await httpJson(`${baseUrl}/auth/login`, { method: 'POST', body: { email: DEMO_USERS[0]!.email } });
    assert.equal(during.status, 200);
    assert.ok(logLines.some((l) => l.includes('Session cache write failed')));

    // Enable fail_requests=true
    await httpJson(`${baseUrl}/internal/fault`, {
      method: 'POST',
      body: {
        mode: 'cache_unavailable',
        fallback_latency_ms: 10,
        fail_requests: true,
        duration_seconds: 30
      }
    });
    const failedVerify = await httpJson<{ error: string }>(`${baseUrl}/auth/verify`, {
      headers: { authorization: `Bearer ${login.data.token}` }
    });
    assert.equal(failedVerify.status, 503);
    assert.equal(failedVerify.data.error, 'cache_unavailable');

    // Clear fault and verify recovery
    await httpJson(`${baseUrl}/internal/fault`, { method: 'DELETE' });
    const recoveredVerify = await httpJson<{ valid: boolean }>(`${baseUrl}/auth/verify`, {
      headers: { authorization: `Bearer ${login.data.token}` }
    });
    assert.equal(recoveredVerify.status, 200);
    assert.equal(recoveredVerify.data.valid, true);

    // Symptom-only realistic logs with required attributes and no "Simulated" wording
    const allLogs = logLines.join('\n');
    assert.ok(!/simulated/i.test(allLogs));
    const parsedLogs = logLines.map((l) => JSON.parse(l) as { message: string; severity: string; attributes: Record<string, unknown> });
    const cacheWarn = parsedLogs.find((l) => l.severity === 'WARN' && l.attributes.cache_status === 'unavailable');
    assert.ok(cacheWarn);
    assert.equal(cacheWarn.attributes.dependency, 'session-cache');
    assert.equal(cacheWarn.attributes.dependency_status, 'unavailable');
    assert.equal(cacheWarn.attributes.error_code, 'ECONNREFUSED');

    // Cache client span emitted with peer.kind=cache
    await spanRecorder.flush();
    const spans = exportedTraces.flatMap((t) =>
      t.resourceSpans.flatMap((rs) => rs.scopeSpans.flatMap((ss) => ss.spans))
    );
    const cacheSpan = spans.find((s) => s.name === 'CACHE GET');
    assert.ok(cacheSpan);
    assert.equal(cacheSpan.kind, 3);
    assert.deepEqual(
      cacheSpan.attributes.find((a) => a.key === 'peer.kind')?.value,
      { stringValue: 'cache' }
    );
  });

  it('uses real RESP Redis client when SESSION_CACHE_URL is set and falls back to DB when Redis is down', async () => {
    const store = new Map<string, string>();
    const mockRedis = net.createServer((socket) => {
      let data = '';
      socket.on('data', (chunk) => {
        data += chunk.toString('utf8');
        // Parse basic RESP arrays
        while (data.length > 0 && data[0] === '*') {
          const lines = data.split('\r\n');
          const count = Number(lines[0]!.slice(1));
          if (lines.length < 1 + count * 2 + 1) break;
          const args: string[] = [];
          for (let i = 0; i < count; i++) {
            args.push(lines[2 + i * 2]!);
          }
          const consumed = lines.slice(0, 1 + count * 2).join('\r\n').length + 2;
          data = data.slice(consumed);
          const cmd = args[0]?.toUpperCase();
          if (cmd === 'SET') {
            store.set(args[1]!, args[2]!);
            socket.write('+OK\r\n');
          } else if (cmd === 'GET') {
            const val = store.get(args[1]!);
            if (val === undefined) {
              socket.write('$-1\r\n');
            } else {
              const buf = Buffer.from(val, 'utf8');
              socket.write(`$${buf.length}\r\n${val}\r\n`);
            }
          } else if (cmd === 'DEL') {
            store.delete(args[1]!);
            socket.write(':1\r\n');
          } else {
            socket.write('+OK\r\n');
          }
        }
      });
    });

    await new Promise<void>((resolve) => mockRedis.listen(0, '127.0.0.1', resolve));
    const redisPort = (mockRedis.address() as AddressInfo).port;
    const redisLogs: string[] = [];
    const redisAuthDb = createInMemorySimDb();
    await seedSimulationData(redisAuthDb);
    const redisAuthServer = createAuthServer({
      db: redisAuthDb,
      sessionCacheUrl: `redis://127.0.0.1:${redisPort}`,
      logger: createLogger('sim-auth', {
        stream: {
          write: (chunk: string) => {
            redisLogs.push(chunk);
            return true;
          }
        }
      })
    });
    await new Promise<void>((resolve) => redisAuthServer.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(redisAuthServer.address() as AddressInfo).port}`;

    try {
      const login = await httpJson<{ token: string }>(`${url}/auth/login`, {
        method: 'POST',
        body: { email: DEMO_USERS[0]!.email }
      });
      assert.equal(login.status, 200);
      assert.equal(store.size, 1);

      const hitVerify = await httpJson<{ valid: boolean }>(`${url}/auth/verify`, {
        headers: { authorization: `Bearer ${login.data.token}` }
      });
      assert.equal(hitVerify.status, 200);
      assert.equal(hitVerify.data.valid, true);

      // Stop Redis and confirm genuine connection failure falls back to DB
      await new Promise<void>((resolve) => mockRedis.close(() => resolve()));

      const fallbackVerify = await httpJson<{ valid: boolean }>(`${url}/auth/verify`, {
        headers: { authorization: `Bearer ${login.data.token}` }
      });
      assert.equal(fallbackVerify.status, 200);
      assert.equal(fallbackVerify.data.valid, true);

      const warnLog = redisLogs
        .map((l) => JSON.parse(l) as { severity: string; attributes: Record<string, unknown> })
        .find((l) => l.severity === 'WARN' && l.attributes.cache_status === 'unavailable');
      assert.ok(warnLog);
      assert.equal(warnLog.attributes.dependency, 'session-cache');
      assert.equal(warnLog.attributes.dependency_status, 'unavailable');
      assert.equal(warnLog.attributes.error_code, 'ECONNREFUSED');
    } finally {
      await new Promise<void>((resolve) => redisAuthServer.close(() => resolve()));
    }
  });
});
