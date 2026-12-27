import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { DockerPoller } from '../src/pollers/docker.js';
import { KubernetesPoller } from '../src/pollers/kubernetes.js';
import { RedisPoller } from '../src/pollers/redis.js';
import { FileTailPoller } from '../src/pollers/tail.js';
import type { AdapterContext, InfraEvent } from '../src/types.js';

function listenHttp(server: ReturnType<typeof createHttpServer>): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

function closeServer(server: { close: (cb: () => void) => void }): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('DockerPoller', () => {
  it('refuses to start without COLLECTOR_LABEL_FILTER', () => {
    assert.throws(
      () =>
        new DockerPoller({
          apiUrl: 'http://127.0.0.1:2375',
          ctx: { environment: 'test', serviceMap: {} },
          onEvents: () => {},
          onError: () => {},
        }),
    );
  });

  it('reports CPU throttling only when it lasts two polls and takes a real share of the time', async () => {
    let poll = 0;
    // Throttled periods at each poll, 15 seconds apart: one burst, quiet, then held back most of the time.
    const throttled = [0, 90, 92, 200, 320];
    const server = createHttpServer((req, res) => {
      const { pathname } = new URL(req.url ?? '/', 'http://127.0.0.1');
      res.writeHead(200, { 'content-type': 'application/json' });
      if (pathname === '/containers/json') {
        res.end(JSON.stringify([{ Id: 'c0', Names: ['/svc-1'], Labels: { 'com.docker.compose.project': 'incidentiq' } }]));
      } else if (pathname.endsWith('/stats')) {
        const at = Date.parse('2026-12-26T04:55:00Z') + poll * 15_000;
        res.end(
          JSON.stringify({
            read: new Date(at).toISOString(),
            preread: new Date(at - 1000).toISOString(),
            cpu_stats: { throttling_data: { periods: throttled[poll]! + 4, throttled_periods: throttled[poll] } },
            precpu_stats: { throttling_data: { periods: 0, throttled_periods: 0 } },
          }),
        );
      } else {
        res.end('');
      }
    });
    const apiUrl = await listenHttp(server);
    const events: InfraEvent[] = [];
    const errors: unknown[] = [];
    const poller = new DockerPoller({
      apiUrl,
      ctx: { environment: 'test', serviceMap: {}, labelFilter: { 'com.docker.compose.project': 'incidentiq' } },
      onEvents: (evts) => events.push(...evts),
      onError: (err) => errors.push(err),
    });
    try {
      const reported: number[] = [];
      for (poll = 0; poll < throttled.length; poll += 1) {
        await poller.pollOnce();
        reported.push(events.length);
      }
      assert.deepEqual(errors, []);
      assert.deepEqual(reported, [0, 0, 0, 0, 1]);
      assert.equal(events[0]!.severity, 'error');
      assert.equal(events[0]!.attributes?.cpu_throttled_percent, 80);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('passes label filters, skips /containers/{id}/json, preserves since on error, caps stats concurrency at 5, and isolates failures', async () => {
    let failEvents = true;
    const requestedUrls: string[] = [];
    let inspectCalled = false;
    let inFlightStats = 0;
    let maxInFlightStats = 0;
    let nowValue = 1000;

    const containers = Array.from({ length: 8 }, (_, i) => ({
      Id: `c${i}`,
      Names: [`/svc-${i}-1`],
      Labels: {
        'com.docker.compose.project': 'incidentiq',
        'com.docker.compose.service': `svc-${i}`,
      },
    }));

    const server = createHttpServer(async (req, res) => {
      const urlStr = req.url ?? '/';
      requestedUrls.push(urlStr);
      const parsed = new URL(urlStr, 'http://127.0.0.1');

      if (/^\/containers\/[^/]+\/json$/.test(parsed.pathname)) {
        inspectCalled = true;
        res.writeHead(500);
        res.end();
        return;
      }

      if (parsed.pathname === '/events') {
        if (failEvents) {
          res.writeHead(500);
          res.end('boom');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          `${JSON.stringify({
            Type: 'container',
            Action: 'restart',
            Actor: {
              ID: 'c0',
              Attributes: {
                name: 'svc-0-1',
                'com.docker.compose.project': 'incidentiq',
                'com.docker.compose.service': 'svc-0',
              },
            },
            time: 1005,
          })}\n`,
        );
        return;
      }

      if (parsed.pathname === '/containers/json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(containers));
        return;
      }

      if (/^\/containers\/[^/]+\/stats$/.test(parsed.pathname)) {
        inFlightStats += 1;
        maxInFlightStats = Math.max(maxInFlightStats, inFlightStats);
        await sleep(30);
        inFlightStats -= 1;
        if (parsed.pathname.includes('/c2/')) {
          res.writeHead(500);
          res.end('stats error');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            read: '2026-12-26T04:55:00Z',
            memory_stats: { usage: 950, limit: 1000 },
            cpu_stats: { throttling_data: { periods: 200, throttled_periods: 100 } },
            precpu_stats: { throttling_data: { periods: 100, throttled_periods: 50 } },
          }),
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });

    const apiUrl = await listenHttp(server);
    const events: InfraEvent[] = [];
    const errors: unknown[] = [];

    const poller = new DockerPoller({
      apiUrl,
      ctx: {
        environment: 'test',
        serviceMap: {},
        labelFilter: { 'com.docker.compose.project': 'incidentiq' },
      },
      nowSec: () => nowValue,
      onEvents: (evts) => events.push(...evts),
      onError: (err) => errors.push(err),
    });

    try {
      // First poll: /events fails -> since must remain 1000
      nowValue = 1010;
      await poller.pollOnce();
      assert.equal(poller.currentSinceSec, 1000);
      assert.equal(inspectCalled, false);
      assert.ok(maxInFlightStats > 0 && maxInFlightStats <= 5, `maxInFlightStats=${maxInFlightStats}`);
      // 7 healthy containers with high memory despite c2 failing
      assert.equal(events.length, 7);

      const expectedFilter = encodeURIComponent(
        JSON.stringify({ label: ['com.docker.compose.project=incidentiq'] }),
      );
      const eventsReq = requestedUrls.find((u) => u.startsWith('/events?'));
      const listReq = requestedUrls.find((u) => u.startsWith('/containers/json?'));
      assert.ok(eventsReq?.includes(`filters=${expectedFilter}`));
      assert.ok(listReq?.includes(`filters=${expectedFilter}`));

      // Second poll: /events succeeds -> uses original since=1000 and then advances to 1020
      failEvents = false;
      nowValue = 1020;
      requestedUrls.length = 0;
      await poller.pollOnce();
      const retryEventsReq = requestedUrls.find((u) => u.startsWith('/events?'));
      assert.ok(retryEventsReq?.includes('since=1000&until=1020'));
      assert.equal(poller.currentSinceSec, 1020);
      assert.ok(events.some((e) => e.operation === 'restart'));
    } finally {
      await closeServer(server);
    }
  });

  it('does not start a second poll while the previous one is still running', async () => {
    let eventCalls = 0;
    const server = createHttpServer(async (req, res) => {
      if ((req.url ?? '').startsWith('/events')) {
        eventCalls += 1;
        await sleep(60);
        res.writeHead(200);
        res.end('');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('[]');
    });

    const apiUrl = await listenHttp(server);
    const poller = new DockerPoller({
      apiUrl,
      ctx: {
        environment: 'test',
        serviceMap: {},
        labelFilter: { 'com.docker.compose.project': 'incidentiq' },
      },
      onEvents: () => {},
      onError: () => {},
    });
    try {
      await Promise.all([poller.pollOnce(), poller.pollOnce()]);
      assert.equal(eventCalls, 1);
    } finally {
      await closeServer(server);
    }
  });
});

describe('KubernetesPoller', () => {
  it('sends bearer token from tokenFile and isolates 403 errors per namespace', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'k8s-poller-test-'));
    const tokenFile = join(dir, 'token');
    writeFileSync(tokenFile, 'k8s-test-token\n', 'utf8');

    const authHeaders: string[] = [];
    const server = createHttpServer((req, res) => {
      authHeaders.push(String(req.headers.authorization ?? ''));
      const path = (req.url ?? '').split('?')[0] ?? '';
      if (path.includes('/namespaces/forbidden/')) {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: 'Forbidden' }));
        return;
      }
      if (path === '/api/v1/namespaces/allowed/events') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            kind: 'EventList',
            items: [
              {
                kind: 'Event',
                metadata: { name: 'evt-1', namespace: 'allowed' },
                involvedObject: { kind: 'Pod', name: 'api-1', namespace: 'allowed' },
                reason: 'Unhealthy',
                type: 'Warning',
                message: 'Readiness probe failed',
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ kind: 'List', items: [] }));
    });

    const apiUrl = await listenHttp(server);
    const events: InfraEvent[] = [];
    const errors: unknown[] = [];

    const poller = new KubernetesPoller({
      apiUrl,
      namespaces: ['forbidden', 'allowed'],
      tokenFile,
      ctx: { environment: 'test', serviceMap: {} },
      onEvents: (evts) => events.push(...evts),
      onError: (err) => errors.push(err),
    });

    try {
      await poller.pollOnce();
      assert.ok(authHeaders.length > 0);
      assert.ok(authHeaders.every((h) => h === 'Bearer k8s-test-token'));
      assert.equal(errors.length, 3);
      assert.equal(events.length, 1);
      assert.equal(events[0]!.namespace, 'allowed');
      assert.equal(events[0]!.operation, 'Unhealthy');
    } finally {
      await closeServer(server);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('RedisPoller', () => {
  it('sends AUTH and INFO, handles error replies, and enforces connect timeout', async () => {
    const receivedCommands: string[] = [];
    let replyAuthError = false;

    const server = createTcpServer((socket) => {
      socket.on('data', (chunk) => {
        const text = chunk.toString('utf8');
        receivedCommands.push(text);
        if (text.includes('AUTH')) {
          if (replyAuthError) {
            socket.write('-WRONGPASS invalid username-password pair\r\n');
          } else {
            socket.write('+OK\r\n');
          }
          return;
        }
        if (text.includes('INFO')) {
          const body = 'evicted_keys:5\r\nrejected_connections:2\r\n';
          socket.write(`$${Buffer.byteLength(body, 'utf8')}\r\n${body}\r\n`);
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');

    const ctx: AdapterContext = { environment: 'test', serviceMap: {} };
    const events: InfraEvent[] = [];
    const errors: unknown[] = [];

    try {
      const okPoller = new RedisPoller({
        monitorUrl: `redis://reader:secret@127.0.0.1:${addr.port}`,
        ctx,
        onEvents: (evts) => events.push(...evts),
        onError: (err) => errors.push(err),
      });
      await okPoller.pollOnce();
      assert.equal(errors.length, 0);
      assert.ok(receivedCommands.some((c) => c.includes('AUTH') && c.includes('reader') && c.includes('secret')));
      assert.ok(receivedCommands.some((c) => c.includes('INFO')));
      assert.deepEqual(
        events.map((e) => e.operation).sort(),
        ['evictions', 'rejected_connections'],
      );

      // Error reply from Redis is surfaced to onError
      replyAuthError = true;
      const errPoller = new RedisPoller({
        monitorUrl: `redis://reader:wrong@127.0.0.1:${addr.port}`,
        ctx,
        onEvents: () => {},
        onError: (err) => errors.push(err),
      });
      await errPoller.pollOnce();
      assert.equal(errors.length, 1);
      assert.ok(String(errors[0]).includes('WRONGPASS'));
    } finally {
      await closeServer(server);
    }

    // Timeout against a closed/non-responsive port completes quickly via error callback
    const timeoutErrors: unknown[] = [];
    const timeoutPoller = new RedisPoller({
      monitorUrl: 'redis://127.0.0.1:1',
      ctx,
      connectTimeoutMs: 150,
      readTimeoutMs: 150,
      onEvents: () => {},
      onError: (err) => timeoutErrors.push(err),
    });
    await timeoutPoller.pollOnce();
    assert.equal(timeoutErrors.length, 1);
  });
});

describe('FileTailPoller', () => {
  it('buffers a split line across reads, handles rotation/truncation, and skips overlapping polls', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tail-poller-test-'));
    const logPath = join(dir, 'app.log');
    writeFileSync(logPath, '', 'utf8');

    const chunks: string[] = [];
    let reentered = false;
    const poller = new FileTailPoller({
      files: [logPath],
      onChunk: (_file, text) => {
        chunks.push(text);
        if (!reentered) {
          reentered = true;
          // Re-entrant call while pollOnce is active must be ignored
          poller.pollOnce();
        }
      },
      onError: (file, err) => {
        assert.fail(`unexpected tail error on ${file}: ${String(err)}`);
      },
    });

    try {
      // Partial line without trailing newline emits nothing
      writeFileSync(logPath, 'first half ', 'utf8');
      poller.pollOnce();
      assert.equal(chunks.length, 0);

      // Completing the line emits the full combined line
      writeFileSync(logPath, 'first half second half\n', 'utf8');
      poller.pollOnce();
      assert.deepEqual(chunks, ['first half second half']);

      // Rotation / truncation to a shorter file resets offset to 0
      writeFileSync(logPath, 'rotated\n', 'utf8');
      poller.pollOnce();
      assert.deepEqual(chunks, ['first half second half', 'rotated']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
