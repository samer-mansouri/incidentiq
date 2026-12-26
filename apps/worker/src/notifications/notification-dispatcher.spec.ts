import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import type { DbClient, DbPool, QueryResultRow } from '../outbox/types';
import {
  computeNotificationBackoffMs,
  NotificationDispatcher,
  type NotificationPayload,
} from './notification-dispatcher';
import { validateNotificationUrl } from './url-validator';

const PROJECT_A = '22222222-2222-4222-8222-222222222222';
const PROJECT_B = '66666666-6666-4666-8666-666666666666';

const SEVERITY_RANK: Record<string, number> = {
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
};

interface ChannelRow {
  id: string;
  project_id: string;
  name: string;
  url: string;
  min_severity: string;
  enabled: boolean;
}

interface IncidentRow {
  id: string;
  project_id: string;
  title: string;
  severity: string;
  state: string;
  affected_services: string[];
  opened_at: string;
}

interface InvestigationRow {
  id: string;
  project_id: string;
  incident_id: string;
  state: string;
  finished_at: string | null;
}

interface DeliveryRow {
  id: string;
  project_id: string;
  channel_id: string;
  incident_id: string;
  event: 'incident.opened' | 'incident.recovery_observed' | 'investigation.completed';
  state: 'pending' | 'delivered' | 'failed';
  attempts: number;
  next_attempt_at: string;
  response_code: number | null;
  delivered_at: string | null;
}

class InMemoryNotificationDb implements DbPool {
  readonly projects: Array<{ id: string }> = [{ id: PROJECT_A }, { id: PROJECT_B }];
  readonly channels: ChannelRow[] = [];
  readonly incidents: IncidentRow[] = [];
  readonly investigations: InvestigationRow[] = [];
  readonly deliveries: DeliveryRow[] = [];
  readonly queries: string[] = [];

  private insertDeliveryIfAbsent(
    projectId: string,
    channelId: string,
    incidentId: string,
    event: DeliveryRow['event'],
  ): DeliveryRow | null {
    const exists = this.deliveries.some(
      (d) =>
        d.channel_id === channelId &&
        d.incident_id === incidentId &&
        d.event === event,
    );
    if (exists) return null;
    const row: DeliveryRow = {
      id: randomUUID(),
      project_id: projectId,
      channel_id: channelId,
      incident_id: incidentId,
      event,
      state: 'pending',
      attempts: 0,
      next_attempt_at: new Date(Date.now() - 1000).toISOString(),
      response_code: null,
      delivered_at: null,
    };
    this.deliveries.push(row);
    return row;
  }

  async query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    params: unknown[] = [],
  ): Promise<{ rows: T[] }> {
    const q = text.replace(/\s+/g, ' ').trim();
    this.queries.push(q);

    if (q === 'BEGIN' || q === 'COMMIT' || q === 'ROLLBACK') {
      return { rows: [] };
    }

    if (q === 'SELECT id FROM platform.projects') {
      return { rows: this.projects as unknown as T[] };
    }

    // enqueueForEvent
    if (
      q.startsWith('INSERT INTO platform.notification_deliveries') &&
      q.includes('WHERE c.project_id = $1 AND i.id = $2')
    ) {
      const [projectId, incidentId, event] = params as [
        string,
        string,
        DeliveryRow['event'],
      ];
      const inc = this.incidents.find(
        (i) => i.project_id === projectId && i.id === incidentId,
      );
      if (!inc) return { rows: [] };
      const inserted: Array<{ id: string }> = [];
      for (const ch of this.channels) {
        if (
          ch.project_id === projectId &&
          ch.enabled &&
          (SEVERITY_RANK[ch.min_severity] ?? 9) <= (SEVERITY_RANK[inc.severity] ?? 0)
        ) {
          const row = this.insertDeliveryIfAbsent(projectId, ch.id, inc.id, event);
          if (row) inserted.push({ id: row.id });
        }
      }
      return { rows: inserted as unknown as T[] };
    }

    // enqueuePending: opened incidents in last hour
    if (
      q.startsWith('INSERT INTO platform.notification_deliveries') &&
      q.includes("'incident.opened'")
    ) {
      const [projectId] = params as [string];
      const cutoff = Date.now() - 3_600_000;
      const inserted: Array<{ id: string }> = [];
      for (const inc of this.incidents) {
        if (inc.project_id !== projectId) continue;
        if (new Date(inc.opened_at).getTime() < cutoff) continue;
        for (const ch of this.channels) {
          if (
            ch.project_id === projectId &&
            ch.enabled &&
            (SEVERITY_RANK[ch.min_severity] ?? 9) <= (SEVERITY_RANK[inc.severity] ?? 0)
          ) {
            const row = this.insertDeliveryIfAbsent(
              projectId,
              ch.id,
              inc.id,
              'incident.opened',
            );
            if (row) inserted.push({ id: row.id });
          }
        }
      }
      return { rows: inserted as unknown as T[] };
    }

    // enqueuePending: finished investigations in last hour
    if (
      q.startsWith('INSERT INTO platform.notification_deliveries') &&
      q.includes("'investigation.completed'")
    ) {
      const [projectId] = params as [string];
      const cutoff = Date.now() - 3_600_000;
      const doneStates = new Set(['SUCCEEDED', 'PARTIAL', 'FAILED', 'CANCELLED']);
      const inserted: Array<{ id: string }> = [];
      for (const inv of this.investigations) {
        if (inv.project_id !== projectId) continue;
        if (!inv.finished_at || !doneStates.has(inv.state)) continue;
        if (new Date(inv.finished_at).getTime() < cutoff) continue;
        const inc = this.incidents.find(
          (i) => i.id === inv.incident_id && i.project_id === projectId,
        );
        if (!inc) continue;
        for (const ch of this.channels) {
          if (
            ch.project_id === projectId &&
            ch.enabled &&
            (SEVERITY_RANK[ch.min_severity] ?? 9) <= (SEVERITY_RANK[inc.severity] ?? 0)
          ) {
            const row = this.insertDeliveryIfAbsent(
              projectId,
              ch.id,
              inc.id,
              'investigation.completed',
            );
            if (row) inserted.push({ id: row.id });
          }
        }
      }
      return { rows: inserted as unknown as T[] };
    }

    // dispatchOnce select
    if (q.includes('FOR UPDATE OF d SKIP LOCKED')) {
      const [maxAttempts, limit] = params as [number, number];
      const nowMs = Date.now();
      const rows = this.deliveries
        .filter(
          (d) =>
            d.state === 'pending' &&
            d.attempts < maxAttempts &&
            new Date(d.next_attempt_at).getTime() <= nowMs,
        )
        .slice(0, limit)
        .map((d) => {
          const ch = this.channels.find(
            (c) => c.id === d.channel_id && c.project_id === d.project_id,
          )!;
          const inc = this.incidents.find(
            (i) => i.id === d.incident_id && i.project_id === d.project_id,
          )!;
          return {
            id: d.id,
            project_id: d.project_id,
            channel_id: d.channel_id,
            channel_url: ch.url,
            incident_id: d.incident_id,
            event: d.event,
            attempts: d.attempts,
            incident_title: inc.title,
            incident_severity: inc.severity,
            incident_state: inc.state,
            incident_affected_services: inc.affected_services,
            incident_opened_at: inc.opened_at,
          };
        });
      return { rows: rows as unknown as T[] };
    }

    // dispatchOnce updates
    if (q.startsWith("UPDATE platform.notification_deliveries SET state = 'delivered'")) {
      const [attempts, responseCode, id, projectId] = params as [number, number, string, string];
      const d = this.deliveries.find((r) => r.id === id && r.project_id === projectId);
      if (d) {
        d.state = 'delivered';
        d.attempts = attempts;
        d.response_code = responseCode;
        d.delivered_at = new Date().toISOString();
      }
      return { rows: [] };
    }
    if (q.startsWith("UPDATE platform.notification_deliveries SET state = 'failed'")) {
      if (q.includes('response_code = NULL')) {
        const [attempts, id, projectId] = params as [number, string, string];
        const d = this.deliveries.find((r) => r.id === id && r.project_id === projectId);
        if (d) {
          d.state = 'failed';
          d.attempts = attempts;
          d.response_code = null;
        }
      } else {
        const [attempts, responseCode, id, projectId] = params as [
          number,
          number | null,
          string,
          string,
        ];
        const d = this.deliveries.find((r) => r.id === id && r.project_id === projectId);
        if (d) {
          d.state = 'failed';
          d.attempts = attempts;
          d.response_code = responseCode;
        }
      }
      return { rows: [] };
    }
    if (q.startsWith("UPDATE platform.notification_deliveries SET state = 'pending'")) {
      const [attempts, responseCode, nextAttemptAt, id, projectId] = params as [
        number,
        number | null,
        string,
        string,
        string,
      ];
      const d = this.deliveries.find((r) => r.id === id && r.project_id === projectId);
      if (d) {
        d.state = 'pending';
        d.attempts = attempts;
        d.response_code = responseCode;
        d.next_attempt_at = nextAttemptAt;
      }
      return { rows: [] };
    }

    return { rows: [] };
  }

  async connect(): Promise<DbClient> {
    return {
      query: (text, params) => this.query(text, params),
      release: () => undefined,
    };
  }
}

function listenServer(
  handler: http.RequestListener,
): Promise<{ server: http.Server; url: string }> {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

describe('NotificationDispatcher', () => {
  it('enqueues idempotently for enabled channels matching severity and project', async () => {
    const db = new InMemoryNotificationDb();
    db.channels.push(
      { id: randomUUID(), project_id: PROJECT_A, name: 'high', url: 'http://127.0.0.1:9999/h', min_severity: 'high', enabled: true },
      { id: randomUUID(), project_id: PROJECT_A, name: 'crit', url: 'http://127.0.0.1:9999/c', min_severity: 'critical', enabled: true },
      { id: randomUUID(), project_id: PROJECT_A, name: 'off', url: 'http://127.0.0.1:9999/o', min_severity: 'low', enabled: false },
      { id: randomUUID(), project_id: PROJECT_B, name: 'other', url: 'http://127.0.0.1:9999/b', min_severity: 'low', enabled: true },
    );
    const incId = randomUUID();
    db.incidents.push({
      id: incId,
      project_id: PROJECT_A,
      title: 'Checkout 5xx',
      severity: 'high',
      state: 'OPEN',
      affected_services: ['checkout'],
      opened_at: new Date().toISOString(),
    });

    const dispatcher = new NotificationDispatcher({ db });
    const first = await dispatcher.enqueueForEvent({
      projectId: PROJECT_A,
      incidentId: incId,
      event: 'incident.opened',
    });
    const second = await dispatcher.enqueueForEvent({
      projectId: PROJECT_A,
      incidentId: incId,
      event: 'incident.opened',
    });

    expect(first.enqueued).toBe(1);
    expect(second.enqueued).toBe(0);
    expect(db.deliveries).toHaveLength(1);
  });

  it('scans recent opened incidents and finished investigations in enqueuePending', async () => {
    const db = new InMemoryNotificationDb();
    db.channels.push({
      id: randomUUID(),
      project_id: PROJECT_A,
      name: 'all',
      url: 'http://127.0.0.1:9999/hook',
      min_severity: 'low',
      enabled: true,
    });
    const recentInc = randomUUID();
    const oldInc = randomUUID();
    db.incidents.push(
      {
        id: recentInc,
        project_id: PROJECT_A,
        title: 'Recent',
        severity: 'medium',
        state: 'OPEN',
        affected_services: ['api'],
        opened_at: new Date(Date.now() - 10 * 60_000).toISOString(),
      },
      {
        id: oldInc,
        project_id: PROJECT_A,
        title: 'Old',
        severity: 'high',
        state: 'REVIEW_REQUIRED',
        affected_services: ['api'],
        opened_at: new Date(Date.now() - 3 * 3_600_000).toISOString(),
      },
    );
    db.investigations.push(
      {
        id: randomUUID(),
        project_id: PROJECT_A,
        incident_id: oldInc,
        state: 'SUCCEEDED',
        finished_at: new Date(Date.now() - 5 * 60_000).toISOString(),
      },
      {
        id: randomUUID(),
        project_id: PROJECT_A,
        incident_id: recentInc,
        state: 'RUNNING',
        finished_at: null,
      },
    );

    const dispatcher = new NotificationDispatcher({ db });
    const first = await dispatcher.enqueuePending();
    const second = await dispatcher.enqueuePending();

    expect(first.enqueued).toBe(2);
    expect(second.enqueued).toBe(0);
    expect(db.deliveries.map((d) => d.event).sort()).toEqual([
      'incident.opened',
      'investigation.completed',
    ]);
  });

  it('delivers payload over HTTP and refuses to follow redirects', async () => {
    const received: NotificationPayload[] = [];
    let redirectTargetHits = 0;

    const target = await listenServer((req, res) => {
      redirectTargetHits += 1;
      req.resume();
      res.writeHead(200);
      res.end('ok');
    });
    const okServer = await listenServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => (raw += chunk));
      req.on('end', () => {
        received.push(JSON.parse(raw) as NotificationPayload);
        res.writeHead(200);
        res.end('ok');
      });
    });
    const redirectServer = await listenServer((req, res) => {
      req.resume();
      res.writeHead(302, { Location: `${target.url}/ssrf` });
      res.end();
    });

    try {
      const db = new InMemoryNotificationDb();
      const chOk = randomUUID();
      const chRedirect = randomUUID();
      const incId = randomUUID();
      db.channels.push(
        { id: chOk, project_id: PROJECT_A, name: 'ok', url: `${okServer.url}/hook`, min_severity: 'low', enabled: true },
        { id: chRedirect, project_id: PROJECT_A, name: 'redir', url: `${redirectServer.url}/hook`, min_severity: 'low', enabled: true },
      );
      db.incidents.push({
        id: incId,
        project_id: PROJECT_A,
        title: 'API latency',
        severity: 'high',
        state: 'OPEN',
        affected_services: ['gateway'],
        opened_at: '2026-12-26T02:00:00.000Z',
      });

      const dispatcher = new NotificationDispatcher({
        db,
        allowedHosts: ['127.0.0.1'],
        appBaseUrl: 'http://localhost:3000',
        maxAttempts: 5,
      });

      await dispatcher.enqueueForEvent({
        projectId: PROJECT_A,
        incidentId: incId,
        event: 'incident.opened',
      });
      const result = await dispatcher.dispatchOnce();

      expect(result).toEqual({ delivered: 1, retried: 1, failed: 0 });
      expect(redirectTargetHits).toBe(0);
      expect(received).toHaveLength(1);
      expect(received[0]).toEqual({
        event: 'incident.opened',
        incident: {
          id: incId,
          title: 'API latency',
          severity: 'high',
          state: 'OPEN',
          affected_services: ['gateway'],
          opened_at: '2026-12-26T02:00:00.000Z',
        },
        link: `http://localhost:3000/incidents/${incId}`,
      });
      const redirDelivery = db.deliveries.find((d) => d.channel_id === chRedirect)!;
      expect(redirDelivery.state).toBe('pending');
      expect(redirDelivery.attempts).toBe(1);
      expect(redirDelivery.response_code).toBe(302);
      expect(db.queries.some((q) => q.includes('FOR UPDATE OF d SKIP LOCKED'))).toBe(true);
    } finally {
      await Promise.all([
        closeServer(target.server),
        closeServer(okServer.server),
        closeServer(redirectServer.server),
      ]);
    }
  });

  it('blocks SSRF targets at delivery time and exhausts retries with exponential backoff', async () => {
    expect(computeNotificationBackoffMs(1, 1000, 60000)).toBe(1000);
    expect(computeNotificationBackoffMs(2, 1000, 60000)).toBe(2000);
    expect(computeNotificationBackoffMs(3, 1000, 60000)).toBe(4000);
    expect(validateNotificationUrl('http://0x7f000001/hook', ['127.0.0.1']).valid).toBe(false);
    expect(validateNotificationUrl('http://user:pw@127.0.0.1/hook', ['127.0.0.1']).valid).toBe(false);

    const db = new InMemoryNotificationDb();
    const chSsrf = randomUUID();
    const chFail = randomUUID();
    const incId = randomUUID();
    db.channels.push(
      { id: chSsrf, project_id: PROJECT_A, name: 'ssrf', url: 'http://0x7f000001/hook', min_severity: 'low', enabled: true },
      { id: chFail, project_id: PROJECT_A, name: 'fail', url: 'http://127.0.0.1:9999/hook', min_severity: 'low', enabled: true },
    );
    db.incidents.push({
      id: incId,
      project_id: PROJECT_A,
      title: 'Failure test',
      severity: 'high',
      state: 'OPEN',
      affected_services: ['api'],
      opened_at: new Date().toISOString(),
    });

    let calls = 0;
    const dispatcher = new NotificationDispatcher({
      db,
      allowedHosts: ['127.0.0.1'],
      maxAttempts: 5,
      baseDelayMs: 1000,
      sender: async () => {
        calls += 1;
        return { statusCode: 503 };
      },
    });

    await dispatcher.enqueueForEvent({
      projectId: PROJECT_A,
      incidentId: incId,
      event: 'incident.opened',
    });

    const first = await dispatcher.dispatchOnce();
    expect(first).toEqual({ delivered: 0, retried: 1, failed: 1 });
    expect(calls).toBe(1);
    expect(db.deliveries.find((d) => d.channel_id === chSsrf)?.state).toBe('failed');

    // Simulate 4 more retries reaching maxAttempts = 5
    const failingRow = db.deliveries.find((d) => d.channel_id === chFail)!;
    for (let i = 0; i < 4; i++) {
      failingRow.next_attempt_at = new Date(Date.now() - 1000).toISOString();
      await dispatcher.dispatchOnce();
    }
    expect(failingRow.state).toBe('failed');
    expect(failingRow.attempts).toBe(5);
    expect(failingRow.response_code).toBe(503);
  });
});
