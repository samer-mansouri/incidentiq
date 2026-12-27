import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import Ajv2020 from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import * as jwt from 'jsonwebtoken';
import type { PoolClient, QueryResult, QueryResultRow } from 'pg';
import { AuditService } from '../src/audit/audit.service';
import { JwtAuthGuard } from '../src/auth/jwt-auth.guard';
import { ProjectRbacGuard } from '../src/auth/project-rbac.guard';
import { ApiErrorFilter } from '../src/common/api-error.filter';
import { loadConfig } from '../src/config/env';
import { DatabaseService } from '../src/database/database.service';
import { KnowledgeController } from '../src/knowledge/knowledge.controller';
import { KnowledgeService } from '../src/knowledge/knowledge.service';

interface MemSource {
  id: string;
  project_id: string;
  type: string;
  uri: string;
  display_name: string;
  status: string;
  active_revision_id: string | null;
  created_at: string;
}

interface MemChunk {
  id: string;
  project_id: string;
  source_id: string;
  revision_id: string;
  service_slug: string | null;
  source_type: string;
  path: string;
  line_start: number | null;
  line_end: number | null;
  symbol: string | null;
  heading: string | null;
  text_hash: string;
  text: string;
}

interface MemOutbox {
  id: string;
  event_type: string;
  project_id: string;
  correlation_id: string;
  payload: Record<string, unknown>;
}

class InMemoryKnowledgeDb {
  readonly workspaces = new Map<string, { id: string; name: string }>();
  readonly memberships = new Map<
    string,
    { user_id: string; workspace_id: string; role: string }
  >();
  readonly projects = new Map<
    string,
    { id: string; workspace_id: string; slug: string }
  >();
  readonly sources = new Map<string, MemSource>();
  readonly chunks = new Map<string, MemChunk>();
  readonly outbox: MemOutbox[] = [];
  readonly auditEvents: Array<Record<string, unknown>> = [];

  seedTenant(
    workspaceId: string,
    projectId: string,
    userId: string,
    role: string,
  ): void {
    this.workspaces.set(workspaceId, { id: workspaceId, name: 'ws' });
    this.projects.set(projectId, {
      id: projectId,
      workspace_id: workspaceId,
      slug: `proj-${projectId.slice(0, 6)}`,
    });
    this.memberships.set(`${userId}:${workspaceId}`, {
      user_id: userId,
      workspace_id: workspaceId,
      role,
    });
  }

  async query<T extends QueryResultRow = QueryResultRow>(
    sql: string,
    params: unknown[] = [],
  ): Promise<QueryResult<T>> {
    const normalized = sql.replace(/\s+/g, ' ').trim();

    if (normalized.includes("settings->>'read_only'")) return { rows: [], rowCount: 0 } as never;
    if (
      normalized.startsWith(
        'SELECT p.id AS project_id, p.workspace_id, m.role FROM platform.projects p',
      )
    ) {
      const [projectId, userId] = params as [string, string];
      const project = this.projects.get(projectId);
      if (!project) return { rows: [] as T[] } as QueryResult<T>;
      const m = this.memberships.get(`${userId}:${project.workspace_id}`);
      if (!m) return { rows: [] as T[] } as QueryResult<T>;
      return {
        rows: [
          {
            project_id: project.id,
            workspace_id: project.workspace_id,
            role: m.role,
          } as unknown as T,
        ],
      } as QueryResult<T>;
    }

    if (normalized.startsWith('INSERT INTO platform.knowledge_sources')) {
      const [id, projectId, type, uri, displayName] = params as [
        string,
        string,
        string,
        string,
        string,
      ];
      for (const existing of this.sources.values()) {
        if (existing.project_id === projectId && existing.uri === uri) {
          const err = new Error('duplicate key') as Error & { code?: string };
          err.code = '23505';
          throw err;
        }
      }
      const row: MemSource = {
        id,
        project_id: projectId,
        type,
        uri,
        display_name: displayName,
        status: 'pending',
        active_revision_id: null,
        created_at: new Date().toISOString(),
      };
      this.sources.set(id, row);
      return { rows: [row as unknown as T] } as QueryResult<T>;
    }

    if (
      normalized.startsWith(
        'SELECT s.id, s.project_id, p.workspace_id, s.type, s.uri, s.display_name, s.status, s.active_revision_id, m.role FROM platform.knowledge_sources s',
      )
    ) {
      const [sourceId, actorId] = params as [string, string];
      const src = this.sources.get(sourceId);
      if (!src) return { rows: [] as T[] } as QueryResult<T>;
      const proj = this.projects.get(src.project_id)!;
      const m = this.memberships.get(`${actorId}:${proj.workspace_id}`);
      return {
        rows: [
          {
            ...src,
            workspace_id: proj.workspace_id,
            role: m?.role ?? null,
          } as unknown as T,
        ],
      } as QueryResult<T>;
    }

    if (
      normalized.startsWith(
        "UPDATE platform.knowledge_sources SET status = 'pending'",
      )
    ) {
      const [sourceId, projectId] = params as [string, string];
      const src = this.sources.get(sourceId);
      if (!src || src.project_id !== projectId) {
        return { rows: [] as T[] } as QueryResult<T>;
      }
      src.status = 'pending';
      return { rows: [src as unknown as T] } as QueryResult<T>;
    }

    if (
      normalized.startsWith(
        'SELECT id, project_id, type, uri, display_name, status, active_revision_id FROM platform.knowledge_sources',
      )
    ) {
      const [projectId] = params as [string];
      const rows = Array.from(this.sources.values())
        .filter((s) => s.project_id === projectId)
        .sort((a, b) => b.created_at.localeCompare(a.created_at));
      return { rows: rows as unknown as T[] } as QueryResult<T>;
    }

    if (normalized.startsWith('INSERT INTO platform.outbox')) {
      const [eventType, projectId, correlationId, payloadRaw] = params as [
        string,
        string,
        string,
        string,
      ];
      this.outbox.push({
        id: randomUUID(),
        event_type: eventType,
        project_id: projectId,
        correlation_id: correlationId,
        payload: JSON.parse(payloadRaw) as Record<string, unknown>,
      });
      return { rows: [] as T[] } as QueryResult<T>;
    }

    if (normalized.startsWith('INSERT INTO platform.audit_events')) {
      this.auditEvents.push({ sql: normalized, params });
      return { rows: [] as T[] } as QueryResult<T>;
    }

    if (
      normalized.startsWith(
        'SELECT c.id, c.project_id, c.source_id, c.revision_id',
      )
    ) {
      const projectId = params[0] as string;
      const queryText = (params[1] as string).toLowerCase();
      const terms = queryText.split(/\s+/).filter(Boolean);
      const limit = params[params.length - 1] as number;

      const matches: Array<MemChunk & { score: number }> = [];
      for (const chunk of this.chunks.values()) {
        if (chunk.project_id !== projectId) continue;
        const src = this.sources.get(chunk.source_id);
        if (
          !src ||
          src.status !== 'active' ||
          src.active_revision_id !== chunk.revision_id
        ) {
          continue;
        }
        const hay =
          `${chunk.heading ?? ''} ${chunk.symbol ?? ''} ${chunk.text}`.toLowerCase();
        const score = terms.reduce(
          (acc, t) => acc + (hay.includes(t) ? 1 : 0),
          0,
        );
        if (score > 0) {
          matches.push({ ...chunk, score });
        }
      }
      matches.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
      return {
        rows: matches.slice(0, limit) as unknown as T[],
      } as QueryResult<T>;
    }

    throw new Error(`Unhandled SQL in InMemoryKnowledgeDb: ${normalized}`);
  }

  async withTransaction<T>(
    fn: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = {
      query: (sql: string, params?: unknown[]) => this.query(sql, params),
    } as unknown as PoolClient;
    return fn(client);
  }
}

describe('KnowledgeModule API', () => {
  let app: INestApplication;
  let db: InMemoryKnowledgeDb;

  const schemasDir = path.resolve(
    __dirname,
    '../../../packages/contracts/schemas',
  );
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  const validateSource = ajv.compile(
    JSON.parse(
      fs.readFileSync(
        path.join(schemasDir, 'knowledge-source.schema.json'),
        'utf8',
      ),
    ),
  );
  const validateEnvelope = ajv.compile(
    JSON.parse(
      fs.readFileSync(
        path.join(schemasDir, 'queue-event-envelope.schema.json'),
        'utf8',
      ),
    ),
  );

  const wsA = '11111111-1111-4111-8111-111111111111';
  const projA = '22222222-2222-4222-8222-222222222222';
  const adminA = '33333333-3333-4333-8333-333333333333';
  const engA = '44444444-4444-4444-8444-444444444444';

  const wsB = '55555555-5555-4555-8555-555555555555';
  const projB = '66666666-6666-4666-8666-666666666666';
  const adminB = '77777777-7777-4777-8777-777777777777';

  function signToken(userId: string): string {
    const cfg = loadConfig();
    return jwt.sign(
      { sub: userId, email: `${userId}@example.com`, type: 'access' },
      cfg.jwtAccessSecret,
      { expiresIn: 300 },
    );
  }

  beforeEach(async () => {
    db = new InMemoryKnowledgeDb();
    db.seedTenant(wsA, projA, adminA, 'admin');
    db.seedTenant(wsA, projA, engA, 'engineer');
    db.seedTenant(wsB, projB, adminB, 'admin');

    const moduleRef = await Test.createTestingModule({
      controllers: [KnowledgeController],
      providers: [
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
  });

  it('enforces admin RBAC and emits 202 + outbox knowledge.index on source creation and reindex', async () => {
    const adminToken = signToken(adminA);
    const engToken = signToken(engA);
    const otherAdminToken = signToken(adminB);

    await request(app.getHttpServer())
      .post(`/api/v1/projects/${projA}/sources`)
      .set('Authorization', `Bearer ${engToken}`)
      .send({
        type: 'runbook',
        uri: 'simulation/fixtures/knowledge/payment-runbook.md',
        display_name: 'Payment Runbook',
      })
      .expect(403);

    const createRes = await request(app.getHttpServer())
      .post(`/api/v1/projects/${projA}/sources`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        type: 'runbook',
        uri: 'simulation/fixtures/knowledge/payment-runbook.md',
        display_name: 'Payment Runbook',
      })
      .expect(202);

    expect(validateSource(createRes.body)).toBe(true);
    expect(createRes.body.status).toBe('pending');
    expect(db.outbox).toHaveLength(1);
    expect(db.outbox[0]!.event_type).toBe('knowledge.index');
    expect(validateEnvelope(db.outbox[0]!.payload)).toBe(true);

    await request(app.getHttpServer())
      .post(`/api/v1/projects/${projA}/sources`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        type: 'runbook',
        uri: 'simulation/fixtures/knowledge/payment-runbook.md',
        display_name: 'Duplicate',
      })
      .expect(409);

    const sourceId = createRes.body.id as string;

    await request(app.getHttpServer())
      .post(`/api/v1/sources/${sourceId}/reindex`)
      .set('Authorization', `Bearer ${otherAdminToken}`)
      .expect(403);

    await request(app.getHttpServer())
      .post(`/api/v1/sources/${sourceId}/reindex`)
      .set('Authorization', `Bearer ${engToken}`)
      .expect(403);

    const reindexRes = await request(app.getHttpServer())
      .post(`/api/v1/sources/${sourceId}/reindex`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(202);

    expect(validateSource(reindexRes.body)).toBe(true);
    expect(db.outbox).toHaveLength(2);
    expect(db.outbox[1]!.event_type).toBe('knowledge.index');

    const listRes = await request(app.getHttpServer())
      .get(`/api/v1/projects/${projA}/sources`)
      .set('Authorization', `Bearer ${engToken}`)
      .expect(200);
    expect(listRes.body.items).toHaveLength(1);
  });

  it('scopes lexical FTS search to project_id and active_revision_id', async () => {
    const adminTokenA = signToken(adminA);

    const srcA = (
      await request(app.getHttpServer())
        .post(`/api/v1/projects/${projA}/sources`)
        .set('Authorization', `Bearer ${adminTokenA}`)
        .send({
          type: 'runbook',
          uri: 'runbooks/payment.md',
          display_name: 'Payment Runbook A',
        })
        .expect(202)
    ).body as MemSource;

    const revOld = randomUUID();
    const revActive = randomUUID();
    const storedSrcA = db.sources.get(srcA.id)!;
    storedSrcA.status = 'active';
    storedSrcA.active_revision_id = revActive;

    db.chunks.set('chk-old', {
      id: 'chk-old',
      project_id: projA,
      source_id: srcA.id,
      revision_id: revOld,
      service_slug: 'payment',
      source_type: 'runbook',
      path: 'runbooks/payment.md',
      line_start: 1,
      line_end: 5,
      symbol: null,
      heading: 'Payment',
      text_hash: 'oldhash1234',
      text: 'Legacy 502 payment guidance',
    });

    db.chunks.set('chk-active', {
      id: 'chk-active',
      project_id: projA,
      source_id: srcA.id,
      revision_id: revActive,
      service_slug: 'payment',
      source_type: 'runbook',
      path: 'runbooks/payment.md',
      line_start: 1,
      line_end: 5,
      symbol: null,
      heading: 'Payment',
      text_hash: 'newhash1234',
      text: 'Updated 503 payment timeout guidance',
    });

    const srcB = randomUUID();
    const revB = randomUUID();
    db.sources.set(srcB, {
      id: srcB,
      project_id: projB,
      type: 'runbook',
      uri: 'runbooks/payment.md',
      display_name: 'Payment B',
      status: 'active',
      active_revision_id: revB,
      created_at: new Date().toISOString(),
    });
    db.chunks.set('chk-b', {
      id: 'chk-b',
      project_id: projB,
      source_id: srcB,
      revision_id: revB,
      service_slug: 'payment',
      source_type: 'runbook',
      path: 'runbooks/payment.md',
      line_start: 1,
      line_end: 5,
      symbol: null,
      heading: 'Payment',
      text_hash: 'tenantb1234',
      text: 'Tenant B secret payment notes',
    });

    const searchA = await request(app.getHttpServer())
      .get(`/api/v1/projects/${projA}/knowledge/search?q=payment`)
      .set('Authorization', `Bearer ${adminTokenA}`)
      .expect(200);

    expect(searchA.body.items).toHaveLength(1);
    expect(searchA.body.items[0].revision_id).toBe(revActive);
    expect(searchA.body.items[0].text).toContain('Updated 503');
  });
});
