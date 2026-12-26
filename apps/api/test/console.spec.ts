import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as jwt from 'jsonwebtoken';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import request from 'supertest';
import { AuditService } from '../src/audit/audit.service';
import { JwtAuthGuard } from '../src/auth/jwt-auth.guard';
import { ProjectRbacGuard } from '../src/auth/project-rbac.guard';
import { ApiErrorFilter } from '../src/common/api-error.filter';
import { loadConfig } from '../src/config/env';
import { DatabaseService } from '../src/database/database.service';
import { EvaluationsController } from '../src/evaluations/evaluations.module';
import { EvaluationsService } from '../src/evaluations/evaluations.service';
import { IncidentsService } from '../src/incidents/incidents.service';
import { InsightsController } from '../src/insights/insights.module';
import { InsightsService } from '../src/insights/insights.service';
import { KnowledgeController } from '../src/knowledge/knowledge.controller';
import { KnowledgeService } from '../src/knowledge/knowledge.service';
import { SimulationController } from '../src/simulation/simulation.module';
import { SimulationService } from '../src/simulation/simulation.service';

const PROJECT_A = '22222222-2222-4222-8222-222222222222';
const PROJECT_B = '66666666-6666-4666-8666-666666666666';
const ADMIN = '33333333-3333-4333-8333-333333333333';
const ENGINEER = '44444444-4444-4444-8444-444444444444';
const RUN_A = '99999999-9999-4999-8999-999999999991';
const RUN_B = '99999999-9999-4999-8999-999999999992';
const SOURCE_A = '88888888-8888-4888-8888-888888888881';

type Rows = Array<Record<string, unknown>>;

class ScriptedDb {
  readonly calls: Array<{ sql: string; params: unknown[] }> = [];
  handler: (sql: string, params: unknown[]) => Rows = () => [];

  async query(sql: string, params: unknown[] = []): Promise<{ rows: Rows }> {
    const normalized = sql.replace(/\s+/g, ' ').trim();
    if (normalized.includes('FROM platform.projects p')) {
      const [projectId, userId] = params as [string, string];
      const role = userId === ADMIN ? 'admin' : userId === ENGINEER ? 'engineer' : null;
      if (projectId !== PROJECT_A || !role) return { rows: [] };
      return { rows: [{ project_id: projectId, workspace_id: 'ws-a', role }] };
    }
    this.calls.push({ sql: normalized, params });
    return { rows: this.handler(normalized, params) };
  }
}

function token(userId: string): string {
  return jwt.sign(
    { sub: userId, email: 'user@example.com', type: 'access' },
    loadConfig().jwtAccessSecret,
    { expiresIn: 300 },
  );
}

describe('Operations console endpoints', () => {
  let app: INestApplication;
  let db: ScriptedDb;

  beforeEach(async () => {
    db = new ScriptedDb();
    const moduleRef = await Test.createTestingModule({
      controllers: [
        InsightsController,
        EvaluationsController,
        SimulationController,
        KnowledgeController,
      ],
      providers: [
        InsightsService,
        EvaluationsService,
        SimulationService,
        KnowledgeService,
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
    delete process.env.EVALUATION_RESULTS_DIR;
    delete process.env.SIM_CONTROLLER_URL;
  });

  const get = (url: string, userId = ENGINEER) =>
    request(app.getHttpServer()).get(url).set('Authorization', `Bearer ${token(userId)}`);

  describe('project insights', () => {
    const url = `/api/v1/projects/${PROJECT_A}/insights`;

    it('requires authentication and project membership', async () => {
      await request(app.getHttpServer()).get(url).expect(401);
      const res = await get(`/api/v1/projects/${PROJECT_B}/insights`);
      expect([403, 404]).toContain(res.status);
      expect(db.calls).toHaveLength(0);
    });

    it('rejects unsupported ranges, including inherited object keys', async () => {
      await get(`${url}?range=90d`).expect(400);
      await get(`${url}?range=constructor`).expect(400);
    });

    it('reports missing measurements as null rather than zero', async () => {
      const res = await get(`${url}?range=1h`).expect(200);
      expect(res.body.totals.requests).toBe(0);
      expect(res.body.totals.p95_ms).toBeNull();
      expect(res.body.services).toEqual([]);
      expect(res.body.investigations).toEqual([]);
      expect(res.body.series).toHaveLength(60);
    });

    it('scopes every query to the project and aligns series buckets', async () => {
      const bucketStart = Math.floor(Date.now() / 60_000) * 60_000;
      db.handler = (sql) => {
        if (sql.includes('GROUP BY service_slug, COALESCE') && sql.endsWith('GROUP BY 1')) {
          return [{ bucket: String(bucketStart / 60_000), requests: 4, errors_5xx: 1, p95_ms: 12.34 }];
        }
        if (sql.includes('FROM platform.incidents') && sql.includes('state, count')) {
          return [{ state: 'OPEN', count: 2 }];
        }
        return [];
      };
      const res = await get(`${url}?range=1h`).expect(200);

      const point = res.body.series.find(
        (p: { t: string }) => p.t === new Date(bucketStart).toISOString(),
      );
      expect(point).toMatchObject({ requests: 4, errors_5xx: 1, p95_ms: 12.3 });
      expect(res.body.incidents.by_state).toEqual({ OPEN: 2 });
      expect(db.calls.length).toBeGreaterThan(0);
      for (const call of db.calls) {
        expect(call.sql).toContain('project_id = $1');
        expect(call.params[0]).toBe(PROJECT_A);
      }
    });
  });

  describe('evaluations', () => {
    it('serves recorded artifacts with model metadata and skips unreadable files', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evaluations-'));
      try {
        const artifact = {
          evaluation_run: { id: 'eval-1', started_at: '2026-01-02T00:00:00Z' },
          evaluation_result: { metrics: { root_cause_top1_accuracy: 0.3, retrieval_mrr: null } },
          retrieval_comparison: { k: 5, vector_recall_at_k: 0.75, per_query: [{ q: 'x' }] },
          cost_report: { cost_status: 'unknown' },
        };
        fs.writeFileSync(path.join(dir, 'one.json'), JSON.stringify(artifact));
        fs.writeFileSync(path.join(dir, 'broken.json'), '{');
        fs.writeFileSync(
          path.join(dir, 'index.json'),
          JSON.stringify({ 'one.json': { generation_model: 'model-x' } }),
        );
        process.env.EVALUATION_RESULTS_DIR = dir;

        await request(app.getHttpServer()).get('/api/v1/evaluations').expect(401);
        const res = await get('/api/v1/evaluations').expect(200);
        expect(res.body.items).toHaveLength(1);
        expect(res.body.items[0]).toMatchObject({
          artifact: 'one.json',
          generation_model: 'model-x',
          embedding_model: null,
          cost_status: 'unknown',
          result: { metrics: { root_cause_top1_accuracy: 0.3, retrieval_mrr: null } },
        });
        expect(res.body.items[0].retrieval_comparison).toEqual({ k: 5, vector_recall_at_k: 0.75 });
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('locates the versioned results shipped with the repository', async () => {
      const res = await get('/api/v1/evaluations').expect(200);
      expect(res.body.items.length).toBeGreaterThan(0);
      for (const item of res.body.items) {
        if (item.run.provider_mode === 'openai') expect(item.generation_model).toBeTruthy();
      }
    });
  });

  describe('simulation gateway', () => {
    let controller: http.Server;
    let seen: Array<{ method?: string; url?: string; auth?: string; body: string }>;
    const url = `/api/v1/projects/${PROJECT_A}/simulation/runs`;

    beforeEach(async () => {
      seen = [];
      controller = http.createServer((req, res) => {
        let body = '';
        req.on('data', (chunk) => (body += chunk));
        req.on('end', () => {
          seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
          const send = (status: number, payload: unknown) => {
            res.writeHead(status, { 'content-type': 'application/json' });
            res.end(JSON.stringify(payload));
          };
          if (req.url?.endsWith('/faults')) {
            return send(409, { error: 'fault_active', message: 'A fault is already active' });
          }
          if (req.url?.includes(RUN_B)) return send(200, { id: RUN_B, demo_project_id: PROJECT_B });
          return send(req.method === 'POST' ? 201 : 200, { id: RUN_A, demo_project_id: PROJECT_A });
        });
      });
      await new Promise<void>((resolve) => controller.listen(0, '127.0.0.1', resolve));
      const { port } = controller.address() as AddressInfo;
      process.env.SIM_CONTROLLER_URL = `http://127.0.0.1:${port}`;
    });

    afterEach(async () => {
      await new Promise((resolve) => controller.close(resolve));
    });

    it('is limited to project administrators', async () => {
      await request(app.getHttpServer())
        .post(url)
        .set('Authorization', `Bearer ${token(ENGINEER)}`)
        .send({ seed: 1 })
        .expect(403);
      expect(seen).toHaveLength(0);
    });

    it('binds new runs to the authorized project and uses a short-lived operator token', async () => {
      await request(app.getHttpServer())
        .post(url)
        .set('Authorization', `Bearer ${token(ADMIN)}`)
        .send({ seed: 7, demo_project_id: PROJECT_B, workload_config: { target_rps: 5 } })
        .expect(201);

      expect(JSON.parse(seen[0]!.body)).toEqual({
        seed: 7,
        workload_config: { target_rps: 5 },
        demo_project_id: PROJECT_A,
      });
      const claims = jwt.verify(
        seen[0]!.auth!.replace('Bearer ', ''),
        loadConfig().jwtAccessSecret,
      ) as jwt.JwtPayload;
      expect(claims.role).toBe('demo-operator');
      expect(claims.exp! - claims.iat!).toBeLessThanOrEqual(60);
      expect(db.calls.some((c) => c.sql.startsWith('INSERT INTO platform.audit_events'))).toBe(true);
    });

    it('hides runs that belong to another project and never forwards their mutations', async () => {
      await get(`${url}/${RUN_B}`, ADMIN).expect(404);
      await request(app.getHttpServer())
        .post(`${url}/${RUN_B}/stop`)
        .set('Authorization', `Bearer ${token(ADMIN)}`)
        .expect(404);
      expect(seen.every((r) => r.method === 'GET')).toBe(true);
      await get(`${url}/not-a-uuid`, ADMIN).expect(400);
    });

    it('surfaces controller conflicts and reports an unreachable controller', async () => {
      const conflict = await request(app.getHttpServer())
        .post(`${url}/${RUN_A}/faults`)
        .set('Authorization', `Bearer ${token(ADMIN)}`)
        .send({ scenario_id: 'S01' })
        .expect(409);
      expect(conflict.body).toMatchObject({
        code: 'FAULT_ACTIVE',
        message: 'A fault is already active',
      });

      process.env.SIM_CONTROLLER_URL = 'http://127.0.0.1:1';
      const down = await get(`${url}/${RUN_A}`, ADMIN).expect(502);
      expect(down.body.code).toBe('SIMULATOR_UNAVAILABLE');
    });
  });

  describe('incident list ordering', () => {
    const row = (id: string, severity: string) => ({
      id,
      project_id: PROJECT_A,
      severity,
      occurrence_count: 3,
      opened_at: '2026-01-01T00:00:00.000Z',
      last_seen_at: '2026-01-02T00:00:00.000Z',
      affected_services: [],
    });

    it('pages by the requested sort key and filters by activity and time', async () => {
      const service = new IncidentsService(db as unknown as DatabaseService, {} as never);
      db.handler = () => [row(RUN_A, 'critical'), row(RUN_B, 'high')];
      const page = await service.listIncidents(PROJECT_A, {
        state: 'active',
        from: '2026-01-01T00:00:00Z',
        sort: 'severity',
        order: 'asc',
        limit: 1,
      });
      expect(page.has_more).toBe(true);
      expect(db.calls[0]!.sql).toContain("state NOT IN ('RESOLVED', 'DISMISSED')");
      expect(db.calls[0]!.sql).toContain('last_seen_at >= $2::timestamptz');
      expect(db.calls[0]!.sql).toMatch(/ORDER BY array_position.* ASC, id ASC/);

      await service.listIncidents(PROJECT_A, {
        sort: 'severity',
        order: 'asc',
        cursor: page.next_cursor!,
      });
      expect(db.calls[1]!.sql).toContain('id) > ($2::int, $3::uuid)');
      expect(db.calls[1]!.params.slice(1, 3)).toEqual([4, RUN_A]);
    });

    it('rejects unknown sorts and cursors issued for a different sort', async () => {
      const service = new IncidentsService(db as unknown as DatabaseService, {} as never);
      await expect(
        service.listIncidents(PROJECT_A, { sort: 'title; DROP TABLE x' }),
      ).rejects.toMatchObject({ status: 400 });
      db.handler = () => [row(RUN_A, 'critical'), row(RUN_B, 'high')];
      const page = await service.listIncidents(PROJECT_A, { limit: 1 });
      await expect(
        service.listIncidents(PROJECT_A, { sort: 'occurrences', cursor: page.next_cursor! }),
      ).rejects.toMatchObject({ status: 400 });
    });
  });

  describe('knowledge source detail', () => {
    const url = `/api/v1/projects/${PROJECT_A}/sources`;

    it('returns project-scoped revisions and chunks', async () => {
      db.handler = (sql) => {
        if (sql.includes('FROM platform.knowledge_sources')) {
          return [{ id: SOURCE_A, project_id: PROJECT_A, active_revision_id: 'rev-1' }];
        }
        if (sql.includes('FROM platform.source_revisions')) return [{ id: 'rev-1', chunk_count: 3 }];
        return [{ id: 'chunk-1' }];
      };
      const res = await get(`${url}/${SOURCE_A}`).expect(200);
      expect(res.body.revisions).toEqual([{ id: 'rev-1', chunk_count: 3 }]);
      expect(res.body.chunks).toEqual([{ id: 'chunk-1' }]);
      expect(db.calls.every((c) => c.params.includes(PROJECT_A))).toBe(true);
    });

    it('returns 404 for a source outside the project', async () => {
      await get(`${url}/${SOURCE_A}`).expect(404);
      await get(`${url}/nope`).expect(400);
    });
  });
});
