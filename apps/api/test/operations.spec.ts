import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { AuditService } from '../src/audit/audit.service';
import { JwtAuthGuard } from '../src/auth/jwt-auth.guard';
import { ProjectRbacGuard } from '../src/auth/project-rbac.guard';
import { ApiErrorFilter } from '../src/common/api-error.filter';
import { loadConfig } from '../src/config/env';
import { DatabaseService } from '../src/database/database.service';
import { MemoryController } from '../src/memory/memory.controller';
import { MemoryService } from '../src/memory/memory.service';
import { NotificationsController } from '../src/notifications/notifications.controller';
import { NotificationsService } from '../src/notifications/notifications.service';
import { validateNotificationUrl } from '../src/notifications/url-validator';
import {
  escapeMarkdownInline,
  renderPostmortemMarkdown,
} from '../src/postmortems/postmortem-markdown';
import { PostmortemsController } from '../src/postmortems/postmortems.controller';
import { PostmortemsService } from '../src/postmortems/postmortems.service';
import { SlosController } from '../src/slos/slos.controller';
import {
  classifySloAlert,
  computeBurnRate,
  computeErrorBudgetRemaining,
  computeSli,
} from '../src/slos/slos.math';
import { SlosService } from '../src/slos/slos.service';

const WS_A = '11111111-1111-4111-8111-111111111111';
const PROJECT_A = '22222222-2222-4222-8222-222222222222';
const PROJECT_B = '66666666-6666-4666-8666-666666666666';
const ADMIN = '33333333-3333-4333-8333-333333333333';
const LEAD = '44444444-4444-4444-8444-444444444444';
const ENGINEER = '55555555-5555-4555-8555-555555555555';
const INCIDENT_A = '77777777-7777-4777-8777-777777777771';
const INCIDENT_B = '77777777-7777-4777-8777-777777777772';
const INV_A = '88888888-8888-4888-8888-888888888881';

type Row = Record<string, unknown>;

class OpsFakeDb {
  readonly slos = new Map<string, Row>();
  readonly channels = new Map<string, Row>();
  readonly deliveries: Row[] = [];
  readonly incidents = new Map<string, Row>();
  readonly alerts: Row[] = [];
  readonly incidentAlerts: Row[] = [];
  readonly detectorWindows: Row[] = [];
  readonly telemetryErrorCodes: Row[] = [];
  readonly deployments: Row[] = [];
  readonly infraEvents: Row[] = [];
  readonly investigations: Row[] = [];
  readonly findings = new Map<string, Row>();
  readonly evidence: Row[] = [];
  readonly reviews: Row[] = [];
  readonly memory = new Map<string, Row>();
  readonly postmortems = new Map<string, Row>();
  readonly auditEvents: Row[] = [];
  readonly queries: Array<{ sql: string; params: unknown[] }> = [];
  sloCountsOverride: ((sql: string, params: unknown[]) => Row[]) | null = null;
  reliabilityOverride: ((sql: string, params: unknown[]) => Row[] | null) | null = null;

  constructor() {
    this.incidents.set(INCIDENT_A, {
      id: INCIDENT_A,
      project_id: PROJECT_A,
      fingerprint: 'fp-payment-500',
      title: 'Payment service 5xx spike',
      state: 'RESOLVED',
      severity: 'high',
      origin: 'detector',
      affected_services: ['payment-service', 'checkout-service'],
      opened_at: '2026-12-26T01:00:00.000Z',
      last_seen_at: '2026-12-26T01:30:00.000Z',
      resolved_at: '2026-12-26T01:20:00.000Z',
    });
    this.incidents.set(INCIDENT_B, {
      id: INCIDENT_B,
      project_id: PROJECT_B,
      fingerprint: 'fp-other',
      title: 'Other project incident',
      state: 'OPEN',
      severity: 'critical',
      origin: 'manual',
      affected_services: ['billing'],
      opened_at: '2026-12-26T01:00:00.000Z',
      last_seen_at: '2026-12-26T01:00:00.000Z',
      resolved_at: null,
    });
  }

  private roleFor(userId: string): string | null {
    if (userId === ADMIN) return 'admin';
    if (userId === LEAD) return 'incident_lead';
    if (userId === ENGINEER) return 'engineer';
    return null;
  }

  async withTransaction<T>(fn: (client: OpsFakeDb) => Promise<T>): Promise<T> {
    return fn(this);
  }

  async query(sql: string, params: unknown[] = []): Promise<{ rows: Row[] }> {
    const q = sql.replace(/\s+/g, ' ').trim();

    if (q.includes('FROM platform.projects p')) {
      const [projectId, userId] = params as [string, string];
      const role = this.roleFor(userId);
      if (projectId !== PROJECT_A || !role) return { rows: [] };
      return { rows: [{ project_id: projectId, workspace_id: WS_A, role }] };
    }

    if (q.includes('FROM platform.incidents i JOIN platform.projects p')) {
      const [incidentId, userId] = params as [string, string];
      const role = this.roleFor(userId);
      const inc = this.incidents.get(incidentId);
      if (!inc || inc.project_id !== PROJECT_A || !role) return { rows: [] };
      return { rows: [{ project_id: PROJECT_A, workspace_id: WS_A, role }] };
    }

    this.queries.push({ sql: q, params });

    if (q.startsWith('INSERT INTO platform.audit_events')) {
      const [workspace_id, project_id, actor_id, actor_type, action, resource_type, resource_id, metadata] = params;
      this.auditEvents.push({
        id: randomUUID(),
        workspace_id,
        project_id,
        actor_id,
        actor_type,
        action,
        resource_type,
        resource_id,
        metadata: JSON.parse(String(metadata)),
        created_at: new Date().toISOString(),
      });
      return { rows: [] };
    }

    // SLOs
    if (q.startsWith('SELECT id, project_id, service_slug, name, indicator')) {
      const [projectId] = params as [string];
      return {
        rows: [...this.slos.values()].filter((s) => s.project_id === projectId),
      };
    }
    if (q.startsWith('INSERT INTO platform.slos')) {
      const [project_id, service_slug, name, indicator, objective, latency_threshold_ms, window_hours, created_by] = params;
      for (const s of this.slos.values()) {
        if (s.project_id === project_id && s.name === name) {
          throw Object.assign(new Error('duplicate key'), { code: '23505' });
        }
      }
      const row: Row = {
        id: randomUUID(),
        project_id,
        service_slug,
        name,
        indicator,
        objective: String(objective),
        latency_threshold_ms,
        window_hours,
        created_by,
        created_at: new Date().toISOString(),
      };
      this.slos.set(String(row.id), row);
      return { rows: [row] };
    }
    if (q.startsWith('DELETE FROM platform.slos')) {
      const [id, projectId] = params as [string, string];
      const existing = this.slos.get(id);
      if (!existing || existing.project_id !== projectId) return { rows: [] };
      this.slos.delete(id);
      return { rows: [{ id: existing.id, name: existing.name }] };
    }
    if (q.includes('total_1h') && q.includes('total_24h')) {
      if (this.sloCountsOverride) {
        return { rows: this.sloCountsOverride(q, params) };
      }
      return {
        rows: [{ total: 0, good: 0, total_1h: 0, good_1h: 0, total_6h: 0, good_6h: 0, total_24h: 0, good_24h: 0 }],
      };
    }

    // Reliability summary
    if (this.reliabilityOverride) {
      const override = this.reliabilityOverride(q, params);
      if (override !== null) return { rows: override };
    }
    if (q.includes('HAVING count(*) > 1')) {
      return { rows: [] };
    }
    if (q.includes('unnest(affected_services)')) {
      return { rows: [] };
    }
    if (q.includes('resolved_at IS NOT NULL')) {
      return { rows: [{ count: 0, avg_seconds: null, sample_count: 0 }] };
    }
    if (q.includes('detect_seconds')) {
      return { rows: [{ avg_seconds: null, sample_count: 0 }] };
    }
    if (q.includes('FILTER (WHERE status < 500)::int AS good')) {
      return { rows: [] };
    }
    if (q.startsWith('SELECT count(*)::int AS count FROM platform.incidents WHERE project_id = $1')) {
      return { rows: [{ count: 0 }] };
    }

    // Notification channels & deliveries
    if (q.startsWith('SELECT id, project_id, name, url, min_severity')) {
      const [projectId] = params as [string];
      return {
        rows: [...this.channels.values()].filter((c) => c.project_id === projectId),
      };
    }
    if (q.startsWith('INSERT INTO platform.notification_channels')) {
      const [project_id, name, url, min_severity, enabled, created_by] = params;
      for (const c of this.channels.values()) {
        if (c.project_id === project_id && c.name === name) {
          throw Object.assign(new Error('duplicate key'), { code: '23505' });
        }
      }
      const row: Row = {
        id: randomUUID(),
        project_id,
        name,
        url,
        min_severity,
        enabled,
        created_by,
        created_at: new Date().toISOString(),
      };
      this.channels.set(String(row.id), row);
      return { rows: [row] };
    }
    if (q.startsWith('UPDATE platform.notification_channels SET')) {
      const id = String(params[params.length - 2]);
      const projectId = String(params[params.length - 1]);
      const existing = this.channels.get(id);
      if (!existing || existing.project_id !== projectId) return { rows: [] };
      const setMatch = q.match(/SET (.+) WHERE id =/);
      const assignments = (setMatch?.[1] ?? '').split(',').map((s) => s.trim());
      for (const a of assignments) {
        const [col, placeholder] = a.split('=').map((s) => s.trim());
        const idx = Number((placeholder ?? '').slice(1)) - 1;
        existing[col!] = params[idx];
      }
      return { rows: [{ ...existing }] };
    }
    if (q.startsWith('DELETE FROM platform.notification_channels')) {
      const [id, projectId] = params as [string, string];
      const existing = this.channels.get(id);
      if (!existing || existing.project_id !== projectId) return { rows: [] };
      this.channels.delete(id);
      return { rows: [{ id: existing.id, name: existing.name }] };
    }
    if (q.includes('FROM platform.notification_deliveries d')) {
      const [projectId, limit] = params as [string, number];
      return {
        rows: this.deliveries
          .filter((d) => d.project_id === projectId)
          .slice(0, limit)
          .map((d) => {
            const ch = this.channels.get(String(d.channel_id));
            return {
              ...d,
              channel_name: ch?.name ?? 'unknown',
              channel_url: ch?.url ?? '',
            };
          }),
      };
    }

    // Incidents lookup
    if (q.includes('FROM platform.incidents WHERE id = $1 AND project_id = $2')) {
      const [id, projectId] = params as [string, string];
      const inc = this.incidents.get(id);
      return { rows: inc && inc.project_id === projectId ? [inc] : [] };
    }

    // Reviews
    if (q.includes('FROM platform.reviews WHERE incident_id = $1 AND project_id = $2')) {
      const [incId, projectId] = params as [string, string];
      const rows = this.reviews
        .filter((r) => r.incident_id === incId && r.project_id === projectId)
        .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
      return { rows: q.includes('LIMIT 1') ? rows.slice(0, 1) : rows };
    }

    // Investigations
    if (q.includes('FROM platform.investigations WHERE incident_id = $1 AND project_id = $2')) {
      const [incId, projectId] = params as [string, string];
      const rows = this.investigations
        .filter((i) => i.incident_id === incId && i.project_id === projectId)
        .sort((a, b) => Number(b.attempt) - Number(a.attempt));
      return { rows: q.includes('LIMIT 1') ? rows.slice(0, 1) : rows };
    }

    // Findings & Evidence
    if (q.includes('FROM platform.findings WHERE investigation_id = $1 AND project_id = $2')) {
      const [invId, projectId] = params as [string, string];
      const f = this.findings.get(invId);
      return { rows: f && f.project_id === projectId ? [f] : [] };
    }
    if (q.includes('FROM platform.evidence WHERE investigation_id = $1 AND project_id = $2')) {
      const [invId, projectId] = params as [string, string];
      return {
        rows: this.evidence.filter((e) => e.investigation_id === invId && e.project_id === projectId),
      };
    }

    // Signals
    if (q.includes('FROM platform.detector_windows dw')) {
      const [projectId] = params as [string];
      return {
        rows: this.detectorWindows
          .filter((w) => w.project_id === projectId && w.result === 'breached')
          .map((w) => ({ rule_id: w.rule_id })),
      };
    }
    if (q.includes("attributes->>'error_code' AS error_code")) {
      const [projectId] = params as [string];
      return {
        rows: this.telemetryErrorCodes
          .filter((e) => e.project_id === projectId)
          .map((e) => ({ error_code: e.error_code })),
      };
    }

    // Memory
    if (q.includes('COALESCE(MAX(revision), 0)')) {
      const [incId, projectId] = params as [string, string];
      const maxRev = [...this.memory.values()]
        .filter((m) => m.incident_id === incId && m.project_id === projectId)
        .reduce((max, m) => Math.max(max, Number(m.revision)), 0);
      return { rows: [{ max_revision: maxRev }] };
    }
    if (q.startsWith("UPDATE platform.incident_memory SET trust = 'superseded'")) {
      const [incId, projectId] = params as [string, string];
      const updated: Row[] = [];
      for (const m of this.memory.values()) {
        if (m.incident_id === incId && m.project_id === projectId && m.trust !== 'superseded') {
          m.trust = 'superseded';
          updated.push({ id: m.id });
        }
      }
      return { rows: updated };
    }
    if (q.startsWith('INSERT INTO platform.incident_memory')) {
      const [
        project_id, incident_id, investigation_id, revision, trust,
        cause_category, origin_service, affected_services, signals,
        summary, resolution, reviewed_by, reviewed_at, expires_at, occurred_at,
      ] = params;
      const row: Row = {
        id: randomUUID(),
        project_id,
        incident_id,
        investigation_id,
        revision,
        trust,
        cause_category,
        origin_service,
        affected_services,
        signals,
        summary,
        resolution,
        reviewed_by,
        reviewed_at,
        expires_at,
        occurred_at,
        created_at: new Date().toISOString(),
      };
      this.memory.set(String(row.id), row);
      return { rows: [row] };
    }
    if (q.includes('FROM platform.incident_memory WHERE id = $1 AND project_id = $2')) {
      const [id, projectId] = params as [string, string];
      const m = this.memory.get(id);
      return { rows: m && m.project_id === projectId ? [m] : [] };
    }
    if (q.startsWith('UPDATE platform.incident_memory SET trust = $1')) {
      const [trust, id, projectId] = params as [string, string, string];
      const m = this.memory.get(id);
      if (!m || m.project_id !== projectId) return { rows: [] };
      m.trust = trust;
      return { rows: [{ ...m }] };
    }
    if (q.includes('FROM platform.incident_memory WHERE project_id = $1')) {
      const projectId = params[0];
      let items = [...this.memory.values()].filter((m) => m.project_id === projectId);
      if (q.includes('trust = $2')) {
        items = items.filter((m) => m.trust === params[1]);
      }
      const svcMatch = q.match(/origin_service = \$(\d+)/);
      if (svcMatch) {
        const svc = params[Number(svcMatch[1]) - 1];
        items = items.filter(
          (m) =>
            m.origin_service === svc ||
            (Array.isArray(m.affected_services) && m.affected_services.includes(svc)),
        );
      }
      const limit = Number(params[params.length - 1]);
      return { rows: items.slice(0, limit) };
    }

    // Postmortems dependencies
    if (q.includes('FROM platform.alerts a JOIN platform.incident_alerts ia')) {
      const [incId, projectId] = params as [string, string];
      const linkedIds = new Set(
        this.incidentAlerts
          .filter((ia) => ia.incident_id === incId && ia.project_id === projectId)
          .map((ia) => ia.alert_id),
      );
      return {
        rows: this.alerts.filter((a) => a.project_id === projectId && linkedIds.has(a.id)),
      };
    }
    if (q.includes('FROM platform.audit_events WHERE project_id = $1 AND resource_id = $2')) {
      const [projectId, resourceId] = params as [string, string];
      return {
        rows: this.auditEvents.filter(
          (e) =>
            e.project_id === projectId &&
            e.resource_id === resourceId &&
            (e.action === 'incident.recovery_observed' || e.action === 'incident.state_changed'),
        ),
      };
    }
    if (q.includes('FROM platform.deployments WHERE project_id = $1')) {
      return { rows: this.deployments.filter((d) => d.project_id === params[0]) };
    }
    if (q.includes('FROM platform.infra_events WHERE project_id = $1')) {
      return { rows: this.infraEvents.filter((e) => e.project_id === params[0]) };
    }
    if (q.includes('AS failed FROM requests')) {
      return { rows: [{ total: 0, failed: 0 }] };
    }

    // Postmortems CRUD
    if (q.includes('COALESCE(MAX(version), 0)')) {
      const [incId, projectId] = params as [string, string];
      const maxVer = [...this.postmortems.values()]
        .filter((p) => p.incident_id === incId && p.project_id === projectId)
        .reduce((max, p) => Math.max(max, Number(p.version)), 0);
      return { rows: [{ max_version: maxVer }] };
    }
    if (q.startsWith('INSERT INTO platform.postmortems')) {
      const [project_id, incident_id, version, body, origin, created_by] = params;
      const row: Row = {
        id: randomUUID(),
        project_id,
        incident_id,
        version,
        body: JSON.parse(String(body)),
        origin,
        created_by,
        created_at: new Date().toISOString(),
      };
      this.postmortems.set(String(row.id), row);
      return { rows: [row] };
    }
    if (q.includes('FROM platform.postmortems WHERE incident_id = $1 AND project_id = $2 AND version = $3')) {
      const [incId, projectId, version] = params as [string, string, number];
      const found = [...this.postmortems.values()].find(
        (p) => p.incident_id === incId && p.project_id === projectId && Number(p.version) === Number(version),
      );
      return { rows: found ? [found] : [] };
    }
    if (q.includes('FROM platform.postmortems WHERE incident_id = $1 AND project_id = $2')) {
      const [incId, projectId] = params as [string, string];
      return {
        rows: [...this.postmortems.values()]
          .filter((p) => p.incident_id === incId && p.project_id === projectId)
          .sort((a, b) => Number(b.version) - Number(a.version)),
      };
    }

    return { rows: [] };
  }
}

function token(userId: string): string {
  return jwt.sign(
    { sub: userId, email: 'user@example.com', type: 'access' },
    loadConfig().jwtAccessSecret,
    { expiresIn: 300 },
  );
}

describe('SLOs math', () => {
  it('returns null and no_data when total requests is zero', () => {
    expect(computeSli(0, 0)).toBeNull();
    expect(computeErrorBudgetRemaining(null, 0.999)).toBeNull();
    expect(computeBurnRate(null, 0.999)).toBeNull();
    expect(classifySloAlert(0, { '1h': null, '6h': null, '24h': null })).toBe('no_data');
  });

  it('computes burn rates and classifies fast_burn, slow_burn, and none', () => {
    const obj = 0.999; // budget = 0.001
    // 1.44% error rate => burn rate = 14.4
    expect(computeBurnRate(0.9856, obj)).toBeCloseTo(14.4, 3);
    // 0.6% error rate => burn rate = 6
    expect(computeBurnRate(0.994, obj)).toBeCloseTo(6, 3);
    // 0.3% error rate => burn rate = 3
    expect(computeBurnRate(0.997, obj)).toBeCloseTo(3, 3);
    // Error budget remaining at 0.05% error rate => 0.5
    expect(computeErrorBudgetRemaining(0.9995, obj)).toBeCloseTo(0.5, 5);
    // Error budget exhausted at 0.2% error rate => -1.0
    expect(computeErrorBudgetRemaining(0.998, obj)).toBeCloseTo(-1, 5);

    expect(classifySloAlert(100, { '1h': 14.4, '6h': 6, '24h': 1 })).toBe('fast_burn');
    // High 1h alone without 6h >= 6 is NOT fast_burn
    expect(classifySloAlert(100, { '1h': 20, '6h': 5.9, '24h': 1 })).toBe('none');
    expect(classifySloAlert(100, { '1h': 2, '6h': 6, '24h': 1 })).toBe('slow_burn');
    expect(classifySloAlert(100, { '1h': 1, '6h': 2, '24h': 3 })).toBe('slow_burn');
    expect(classifySloAlert(100, { '1h': 1, '6h': 2, '24h': 2.9 })).toBe('none');
  });
});

describe('Notification URL validation (SSRF)', () => {
  it('allows exact canonical allowlisted hosts', () => {
    expect(validateNotificationUrl('http://localhost:8080/hook', ['localhost', '127.0.0.1']).valid).toBe(true);
    expect(validateNotificationUrl('https://127.0.0.1/webhook/secret', ['localhost', '127.0.0.1']).valid).toBe(true);
  });

  it('rejects credentials, bad schemes, foreign hosts, and IP variants', () => {
    const allowed = ['localhost', '127.0.0.1'];
    const blocked = [
      'http://user:pass@localhost:8080/hook',
      'http://user@127.0.0.1/hook',
      'http://localhost@evil.com/hook',
      'http://evil.com/hook',
      'http://localhost.evil.com/hook',
      'http://169.254.169.254/latest/meta-data/',
      'file:///etc/passwd',
      'ftp://localhost/file',
      'http://0x7f000001/hook',
      'http://2130706433/hook',
      'http://0177.0.0.1/hook',
      'http://127.1/hook',
      'http://[::ffff:127.0.0.1]/hook',
      'http://[::1]/hook',
      'http://localhost\\@evil.com/hook',
    ];
    for (const url of blocked) {
      expect(validateNotificationUrl(url, allowed).valid).toBe(false);
    }
  });
});

describe('Postmortem markdown escaping', () => {
  it('prevents heading, link, image, and HTML injection', () => {
    const payload = '# Injected Heading\n[evil](https://evil.example) ![x](y)\n<script>alert(1)</script>';
    const escaped = escapeMarkdownInline(payload);
    expect(escaped).not.toContain('\n');
    expect(escaped).not.toContain('<script>');
    expect(escaped).toContain('&lt;script&gt;');
    expect(escaped).toContain('\\[evil\\]\\(https://evil.example\\)');

    const md = renderPostmortemMarkdown('Outage', INCIDENT_A, 1, {
      summary: null,
      impact: {
        affected_services: ['payment-service'],
        failed_requests: null,
        total_requests: null,
        duration_seconds: null,
      },
      timeline: [],
      detection: null,
      root_cause: { text: null, basis: 'undetermined', evidence_ids: [] },
      contributing_factors: [],
      mitigation: null,
      recovery: null,
      lessons: [],
      follow_ups: [{ action: 'Add alert', owner: null }],
      evidence: [{ id: 'E1', kind: 'log_event', source_ref: 'app.log', excerpt: payload }],
    });

    expect(md).toContain('Not recorded');
    expect(md).not.toMatch(/^# Injected Heading/m);
    expect(md).not.toContain('<script>');
    expect(md).not.toContain('[evil](https://evil.example)');
    expect(md).not.toContain('![x](y)');
  });
});

describe('Operations API endpoints', () => {
  let app: INestApplication;
  let db: OpsFakeDb;

  beforeEach(async () => {
    delete process.env.NOTIFICATION_ALLOWED_HOSTS;
    db = new OpsFakeDb();
    const moduleRef = await Test.createTestingModule({
      controllers: [
        SlosController,
        NotificationsController,
        MemoryController,
        PostmortemsController,
      ],
      providers: [
        SlosService,
        NotificationsService,
        MemoryService,
        PostmortemsService,
        AuditService,
        JwtAuthGuard,
        ProjectRbacGuard,
        { provide: DatabaseService, useValue: db },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalFilters(new ApiErrorFilter());
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  const auth = (userId: string) => ({ Authorization: `Bearer ${token(userId)}` });

  describe('SLOs and reliability summary', () => {
    it('enforces tenancy and roles', async () => {
      await request(app.getHttpServer())
        .get(`/api/v1/projects/${PROJECT_B}/slos`)
        .set(auth(ADMIN))
        .expect(403);
      expect(db.queries).toHaveLength(0);

      await request(app.getHttpServer())
        .post(`/api/v1/projects/${PROJECT_A}/slos`)
        .set(auth(ENGINEER))
        .send({ service_slug: 'payment', name: 'avail', indicator: 'availability', objective: 0.999 })
        .expect(403);
    });

    it('supports CRUD and reports no_data rather than 100% when empty', async () => {
      const created = await request(app.getHttpServer())
        .post(`/api/v1/projects/${PROJECT_A}/slos`)
        .set(auth(LEAD))
        .send({
          service_slug: 'payment-service',
          name: 'payment-availability',
          indicator: 'availability',
          objective: 0.999,
          window_hours: 168,
        })
        .expect(201);

      expect(created.body.objective).toBe(0.999);

      // Duplicate name -> 409
      await request(app.getHttpServer())
        .post(`/api/v1/projects/${PROJECT_A}/slos`)
        .set(auth(LEAD))
        .send({
          service_slug: 'payment-service',
          name: 'payment-availability',
          indicator: 'availability',
          objective: 0.999,
        })
        .expect(409);

      // Latency SLO without threshold -> 400
      await request(app.getHttpServer())
        .post(`/api/v1/projects/${PROJECT_A}/slos`)
        .set(auth(LEAD))
        .send({
          service_slug: 'payment-service',
          name: 'payment-latency',
          indicator: 'latency',
          objective: 0.99,
        })
        .expect(400);

      const report = await request(app.getHttpServer())
        .get(`/api/v1/projects/${PROJECT_A}/slos/report`)
        .set(auth(ENGINEER))
        .expect(200);

      expect(report.body.items).toHaveLength(1);
      expect(report.body.items[0].sli).toBeNull();
      expect(report.body.items[0].error_budget_remaining).toBeNull();
      expect(report.body.items[0].burn_rate).toEqual({ '1h': null, '6h': null, '24h': null });
      expect(report.body.items[0].alert).toBe('no_data');

      // Now simulate fast burn telemetry counts
      db.sloCountsOverride = () => [
        { total: 1000, good: 990, total_1h: 100, good_1h: 98, total_6h: 500, good_6h: 495, total_24h: 1000, good_24h: 990 },
      ];
      const burnReport = await request(app.getHttpServer())
        .get(`/api/v1/projects/${PROJECT_A}/slos/report`)
        .set(auth(ENGINEER))
        .expect(200);
      expect(burnReport.body.items[0].burn_rate['1h']).toBe(20);
      expect(burnReport.body.items[0].burn_rate['6h']).toBe(10);
      expect(burnReport.body.items[0].alert).toBe('fast_burn');

      await request(app.getHttpServer())
        .delete(`/api/v1/projects/${PROJECT_A}/slos/${created.body.id}`)
        .set(auth(ENGINEER))
        .expect(403);

      await request(app.getHttpServer())
        .delete(`/api/v1/projects/${PROJECT_A}/slos/${created.body.id}`)
        .set(auth(ADMIN))
        .expect(200);

      // Missing SLO -> 404
      await request(app.getHttpServer())
        .delete(`/api/v1/projects/${PROJECT_A}/slos/${created.body.id}`)
        .set(auth(ADMIN))
        .expect(404);
    });

    it('returns reliability summary with null metrics when no samples exist', async () => {
      await request(app.getHttpServer())
        .get(`/api/v1/projects/${PROJECT_A}/reliability?range=90d`)
        .set(auth(ENGINEER))
        .expect(400);

      const res = await request(app.getHttpServer())
        .get(`/api/v1/projects/${PROJECT_A}/reliability?range=7d`)
        .set(auth(ENGINEER))
        .expect(200);

      expect(res.body.range).toBe('7d');
      expect(res.body.incidents_opened).toBe(0);
      expect(res.body.mttr_seconds).toEqual({ value: null, sample_count: 0 });
      expect(res.body.time_to_detect_seconds).toEqual({ value: null, sample_count: 0 });
      expect(res.body.recurring_fingerprints).toEqual([]);
      expect(res.body.availability_per_service).toEqual([]);
    });
  });

  describe('Notifications API', () => {
    it('restricts channel CRUD to admins and masks URL paths', async () => {
      await request(app.getHttpServer())
        .post(`/api/v1/projects/${PROJECT_A}/notification-channels`)
        .set(auth(LEAD))
        .send({ name: 'ops', url: 'http://127.0.0.1:9000/services/SECRET' })
        .expect(403);

      await request(app.getHttpServer())
        .post(`/api/v1/projects/${PROJECT_A}/notification-channels`)
        .set(auth(ADMIN))
        .send({ name: 'bad', url: 'http://0x7f000001/hook' })
        .expect(400);

      const created = await request(app.getHttpServer())
        .post(`/api/v1/projects/${PROJECT_A}/notification-channels`)
        .set(auth(ADMIN))
        .send({
          name: 'ops-webhook',
          url: 'http://127.0.0.1:9000/services/T123/B456/TOPSECRET?token=xyz',
          min_severity: 'high',
        })
        .expect(201);

      expect(created.body.url).toBe('http://127.0.0.1:9000/***');
      expect(JSON.stringify(created.body)).not.toContain('TOPSECRET');
      expect(JSON.stringify(db.auditEvents)).not.toContain('TOPSECRET');

      db.deliveries.push({
        id: randomUUID(),
        project_id: PROJECT_A,
        channel_id: created.body.id,
        incident_id: INCIDENT_A,
        event: 'incident.opened',
        state: 'delivered',
        attempts: 1,
        next_attempt_at: new Date().toISOString(),
        response_code: 200,
        created_at: new Date().toISOString(),
        delivered_at: new Date().toISOString(),
      });

      const deliveries = await request(app.getHttpServer())
        .get(`/api/v1/projects/${PROJECT_A}/notification-deliveries`)
        .set(auth(ENGINEER))
        .expect(200);
      expect(deliveries.body.items[0].channel_url).toBe('http://127.0.0.1:9000/***');
      expect(JSON.stringify(deliveries.body)).not.toContain('TOPSECRET');

      // Cross-project update -> 403
      await request(app.getHttpServer())
        .patch(`/api/v1/projects/${PROJECT_B}/notification-channels/${created.body.id}`)
        .set(auth(ADMIN))
        .send({ enabled: false })
        .expect(403);

      const updated = await request(app.getHttpServer())
        .patch(`/api/v1/projects/${PROJECT_A}/notification-channels/${created.body.id}`)
        .set(auth(ADMIN))
        .send({ enabled: false })
        .expect(200);
      expect(updated.body.enabled).toBe(false);
    });
  });

  describe('Incident memory lifecycle', () => {
    it('requires a review (409), handles accept/modify/reject revisions, and enforces tenancy', async () => {
      // Cross-project incident -> 403
      await request(app.getHttpServer())
        .post(`/api/v1/incidents/${INCIDENT_B}/memory`)
        .set(auth(LEAD))
        .send({})
        .expect(403);

      // No review -> 409
      await request(app.getHttpServer())
        .post(`/api/v1/incidents/${INCIDENT_A}/memory`)
        .set(auth(LEAD))
        .send({})
        .expect(409);

      // Engineer forbidden
      await request(app.getHttpServer())
        .post(`/api/v1/incidents/${INCIDENT_A}/memory`)
        .set(auth(ENGINEER))
        .send({})
        .expect(403);

      db.investigations.push({
        id: INV_A,
        project_id: PROJECT_A,
        incident_id: INCIDENT_A,
        attempt: 1,
        state: 'SUCCEEDED',
        started_at: '2026-12-26T01:02:00.000Z',
        finished_at: '2026-12-26T01:04:00.000Z',
        created_at: '2026-12-26T01:01:30.000Z',
      });
      db.findings.set(INV_A, {
        project_id: PROJECT_A,
        investigation_id: INV_A,
        structured_output: {
          hypotheses: [
            {
              rank: 1,
              cause_category: 'connection_pool_exhaustion',
              affected_service: 'payment-service',
              summary: 'Pool exhausted after traffic burst',
              supporting_evidence: ['E1'],
            },
          ],
        },
      });
      db.detectorWindows.push(
        { project_id: PROJECT_A, rule_id: 'error_rate_spike', result: 'breached' },
        { project_id: PROJECT_A, rule_id: 'latency_spike', result: 'healthy' },
      );
      db.telemetryErrorCodes.push(
        { project_id: PROJECT_A, error_code: 'POOL_TIMEOUT' },
        { project_id: PROJECT_A, error_code: 'POOL_TIMEOUT' },
      );
      db.reviews.push({
        id: randomUUID(),
        project_id: PROJECT_A,
        incident_id: INCIDENT_A,
        investigation_id: INV_A,
        actor_id: LEAD,
        decision: 'accept',
        revised_summary: null,
        reason: 'Matches metrics',
        created_at: '2026-12-26T01:10:00.000Z',
      });

      const rev1 = await request(app.getHttpServer())
        .post(`/api/v1/incidents/${INCIDENT_A}/memory`)
        .set(auth(LEAD))
        .send({ resolution: 'Raised max pool size' })
        .expect(201);

      expect(rev1.body.revision).toBe(1);
      expect(rev1.body.trust).toBe('validated');
      expect(rev1.body.cause_category).toBe('connection_pool_exhaustion');
      expect(rev1.body.origin_service).toBe('payment-service');
      expect(rev1.body.reviewed_by).toBe(LEAD);
      expect(rev1.body.signals).toEqual(['POOL_TIMEOUT', 'error_rate_spike']);
      expect(rev1.body.expires_at).toBeTruthy();

      // Modify review creates rev 2 and supersedes rev 1
      db.reviews.push({
        id: randomUUID(),
        project_id: PROJECT_A,
        incident_id: INCIDENT_A,
        investigation_id: INV_A,
        actor_id: LEAD,
        decision: 'modify',
        revised_summary: 'Corrected: pool leak in checkout callback',
        reason: 'Found leak',
        created_at: '2026-12-26T01:15:00.000Z',
      });

      const rev2 = await request(app.getHttpServer())
        .post(`/api/v1/incidents/${INCIDENT_A}/memory`)
        .set(auth(LEAD))
        .send({})
        .expect(201);

      expect(rev2.body.revision).toBe(2);
      expect(rev2.body.trust).toBe('validated');
      expect(rev2.body.summary).toBe('Corrected: pool leak in checkout callback');
      expect(db.memory.get(rev1.body.id)?.trust).toBe('superseded');

      // Reject review creates rev 3 with trust = rejected
      db.reviews.push({
        id: randomUUID(),
        project_id: PROJECT_A,
        incident_id: INCIDENT_A,
        investigation_id: INV_A,
        actor_id: ADMIN,
        decision: 'reject',
        revised_summary: null,
        reason: 'Disproved by packet capture',
        created_at: '2026-12-26T01:20:00.000Z',
      });
      const rev3 = await request(app.getHttpServer())
        .post(`/api/v1/incidents/${INCIDENT_A}/memory`)
        .set(auth(ADMIN))
        .send({})
        .expect(201);
      expect(rev3.body.trust).toBe('rejected');

      // Filter by trust and service
      const list = await request(app.getHttpServer())
        .get(`/api/v1/projects/${PROJECT_A}/memory?trust=superseded&service=payment-service`)
        .set(auth(ENGINEER))
        .expect(200);
      expect(list.body.items).toHaveLength(2);

      // Cannot PATCH trust to validated
      await request(app.getHttpServer())
        .patch(`/api/v1/projects/${PROJECT_A}/memory/${rev3.body.id}`)
        .set(auth(LEAD))
        .send({ trust: 'validated', reason: 'nope' })
        .expect(400);

      // PATCH trust to superseded requires reason and records audit event
      const patched = await request(app.getHttpServer())
        .patch(`/api/v1/projects/${PROJECT_A}/memory/${rev3.body.id}`)
        .set(auth(LEAD))
        .send({ trust: 'superseded', reason: 'Replaced by newer finding' })
        .expect(200);
      expect(patched.body.trust).toBe('superseded');
      expect(db.auditEvents.some((e) => e.action === 'memory.trust_updated')).toBe(true);
    });
  });

  describe('Postmortems', () => {
    it('generates drafts, versions edits, and exports escaped markdown and json', async () => {
      db.evidence.push({
        local_id: 'E1',
        project_id: PROJECT_A,
        investigation_id: INV_A,
        kind: 'log_event',
        source_ref: 'payment.log',
        excerpt: '# Spoof\n[bad](https://evil.example)\n<script>alert(1)</script>',
      });
      db.investigations.push({
        id: INV_A,
        project_id: PROJECT_A,
        incident_id: INCIDENT_A,
        attempt: 1,
        state: 'SUCCEEDED',
        started_at: '2026-12-26T01:02:00.000Z',
        finished_at: '2026-12-26T01:05:00.000Z',
        created_at: '2026-12-26T01:01:00.000Z',
      });
      db.findings.set(INV_A, {
        project_id: PROJECT_A,
        investigation_id: INV_A,
        structured_output: {
          hypotheses: [
            { rank: 1, summary: 'DB pool saturated', supporting_evidence: ['E1'] },
          ],
          recommended_actions: [{ action: 'Tune pool size' }],
        },
      });
      db.deployments.push({
        project_id: PROJECT_A,
        service_slug: 'payment-service',
        kind: 'deploy',
        revision: 'v2.4.1',
        status: 'succeeded',
        change_summary: 'Updated pool config',
        started_at: '2026-12-26T00:50:00.000Z',
      });
      db.infraEvents.push({
        project_id: PROJECT_A,
        source_type: 'kubernetes',
        category: 'lifecycle',
        operation: 'restart',
        service_slug: 'payment-service',
        message: 'Pod restarted',
        event_time: '2026-12-26T01:03:00.000Z',
      });
      db.auditEvents.push({
        project_id: PROJECT_A,
        resource_id: INCIDENT_A,
        action: 'incident.recovery_observed',
        metadata: { note: 'Error rate normalized' },
        created_at: '2026-12-26T01:18:00.000Z',
      });

      const draft = await request(app.getHttpServer())
        .post(`/api/v1/incidents/${INCIDENT_A}/postmortems`)
        .set(auth(LEAD))
        .expect(201);

      expect(draft.body.version).toBe(1);
      expect(draft.body.origin).toBe('generated');
      expect(draft.body.body.impact.failed_requests).toBeNull();
      expect(draft.body.body.impact.total_requests).toBeNull();
      expect(draft.body.body.impact.duration_seconds).toBe(1200);
      expect(draft.body.body.root_cause.basis).toBe('unreviewed');
      expect(draft.body.body.lessons).toEqual([]);
      expect(draft.body.body.follow_ups).toEqual([{ action: 'Tune pool size', owner: null }]);
      const sources = draft.body.body.timeline.map((t: { source: string }) => t.source);
      expect(sources).toEqual(
        expect.arrayContaining(['incident', 'deployment', 'infra_event', 'investigation', 'audit']),
      );

      // Save edited version as v2
      const editedBody = { ...draft.body.body, lessons: ['Review pool limits before rollout'] };
      const edited = await request(app.getHttpServer())
        .put(`/api/v1/incidents/${INCIDENT_A}/postmortems`)
        .set(auth(LEAD))
        .send(editedBody)
        .expect(200);
      expect(edited.body.version).toBe(2);
      expect(edited.body.origin).toBe('edited');

      // Export markdown v1
      const mdRes = await request(app.getHttpServer())
        .get(`/api/v1/incidents/${INCIDENT_A}/postmortems/1/export?format=markdown`)
        .set(auth(ENGINEER))
        .expect(200);
      expect(mdRes.headers['content-type']).toContain('text/markdown');
      expect(mdRes.text).toContain('Not recorded');
      expect(mdRes.text).not.toMatch(/^# Spoof/m);
      expect(mdRes.text).not.toContain('<script>');
      expect(mdRes.text).not.toContain('[bad](https://evil.example)');

      // Export json v2
      const jsonRes = await request(app.getHttpServer())
        .get(`/api/v1/incidents/${INCIDENT_A}/postmortems/2/export?format=json`)
        .set(auth(ENGINEER))
        .expect(200);
      expect(jsonRes.body.version).toBe(2);
      expect(jsonRes.body.body.lessons).toEqual(['Review pool limits before rollout']);
    });
  });
});
