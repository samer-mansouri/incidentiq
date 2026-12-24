import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as jwt from 'jsonwebtoken';
import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient, QueryResult, QueryResultRow } from 'pg';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { AuditModule } from '../src/audit/audit.module';
import { AuthModule } from '../src/auth/auth.module';
import { hashPassword, verifyPassword } from '../src/auth/password';
import { RateLimiterService } from '../src/auth/rate-limiter.service';
import { ApiErrorFilter } from '../src/common/api-error.filter';
import { DatabaseModule } from '../src/database/database.module';
import { DatabaseService } from '../src/database/database.service';
import { IncidentsModule } from '../src/incidents/incidents.module';
import { InternalModule } from '../src/internal/internal.module';
import { InvestigationsModule } from '../src/investigations/investigations.module';
import { KnowledgeModule } from '../src/knowledge/knowledge.module';
import { ReportsModule } from '../src/reports/reports.module';
import { redactTelemetryPayload, redactText } from '../src/telemetry/redact';
import { TelemetryModule } from '../src/telemetry/telemetry.module';
import { InMemoryDatabaseService } from './in-memory-db';

describe('Security & Reliability Audit: Auth, RBAC, Tenant Isolation & Input Validation', () => {
  let app: INestApplication;
  let db: InMemoryDatabaseService;
  let rateLimiter: RateLimiterService;

  const wsAId = randomUUID();
  const wsBId = randomUUID();
  const projAId = randomUUID();
  const projBId = randomUUID();

  const adminAId = randomUUID();
  const leadAId = randomUUID();
  const engineerAId = randomUUID();
  const disabledUserId = randomUUID();
  const adminBId = randomUUID();

  let adminAToken = '';
  let adminARefresh = '';
  let leadAToken = '';
  let engineerAToken = '';
  let adminBToken = '';
  let incidentAId = '';

  beforeAll(async () => {
    process.env.LOGIN_RATE_LIMIT_MAX = '5';
    process.env.LOGIN_RATE_LIMIT_WINDOW_MS = '60000';
    process.env.JWT_ACCESS_SECRET = 'sec-audit-access-secret';
    process.env.INTERNAL_SERVICE_JWT_SECRET = 'sec-audit-internal-secret';

    db = new InMemoryDatabaseService();

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(DatabaseService)
      .useValue(db)
      .compile();

    app = moduleRef.createNestApplication();
    app.useGlobalFilters(new ApiErrorFilter());
    await app.init();

    rateLimiter = moduleRef.get(RateLimiterService);

    const pwHash = await hashPassword('StrongPass!2026');
    db.users.push(
      {
        id: adminAId,
        email: 'sec-admin-a@example.com',
        password_hash: pwHash,
        status: 'active',
        created_at: new Date().toISOString(),
      },
      {
        id: leadAId,
        email: 'sec-lead-a@example.com',
        password_hash: pwHash,
        status: 'active',
        created_at: new Date().toISOString(),
      },
      {
        id: engineerAId,
        email: 'sec-eng-a@example.com',
        password_hash: pwHash,
        status: 'active',
        created_at: new Date().toISOString(),
      },
      {
        id: disabledUserId,
        email: 'sec-disabled@example.com',
        password_hash: pwHash,
        status: 'disabled',
        created_at: new Date().toISOString(),
      },
      {
        id: adminBId,
        email: 'sec-admin-b@example.com',
        password_hash: pwHash,
        status: 'active',
        created_at: new Date().toISOString(),
      },
    );

    db.workspaces.push(
      { id: wsAId, name: 'Tenant A', created_at: new Date().toISOString() },
      { id: wsBId, name: 'Tenant B', created_at: new Date().toISOString() },
    );

    db.memberships.push(
      {
        id: randomUUID(),
        user_id: adminAId,
        workspace_id: wsAId,
        role: 'admin',
        capabilities: ['*'],
        created_at: new Date().toISOString(),
      },
      {
        id: randomUUID(),
        user_id: leadAId,
        workspace_id: wsAId,
        role: 'incident_lead',
        capabilities: ['incidents:write'],
        created_at: new Date().toISOString(),
      },
      {
        id: randomUUID(),
        user_id: engineerAId,
        workspace_id: wsAId,
        role: 'engineer',
        capabilities: ['incidents:read'],
        created_at: new Date().toISOString(),
      },
      {
        id: randomUUID(),
        user_id: adminBId,
        workspace_id: wsBId,
        role: 'admin',
        capabilities: ['*'],
        created_at: new Date().toISOString(),
      },
    );

    db.projects.push(
      {
        id: projAId,
        workspace_id: wsAId,
        name: 'Project A',
        slug: 'project-a',
        environment: 'simulation',
        settings_version: 1,
        created_at: new Date().toISOString(),
      },
      {
        id: projBId,
        workspace_id: wsBId,
        name: 'Project B',
        slug: 'project-b',
        environment: 'simulation',
        settings_version: 1,
        created_at: new Date().toISOString(),
      },
    );

    const login = async (email: string) => {
      const res = await request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .send({ email, password: 'StrongPass!2026' })
        .expect(200);
      return res.body as { access_token: string; refresh_token: string };
    };

    const a = await login('sec-admin-a@example.com');
    adminAToken = a.access_token;
    adminARefresh = a.refresh_token;
    leadAToken = (await login('sec-lead-a@example.com')).access_token;
    engineerAToken = (await login('sec-eng-a@example.com')).access_token;
    adminBToken = (await login('sec-admin-b@example.com')).access_token;

    const incRes = await request(app.getHttpServer())
      .post(`/api/v1/projects/${projAId}/incidents`)
      .set('Authorization', `Bearer ${leadAToken}`)
      .send({
        title: 'Tenant A Checkout Outage',
        fingerprint: 'fp-tenant-a-001',
        severity: 'high',
        affected_services: ['payment'],
      })
      .expect(201);
    incidentAId = incRes.body.id;
  });

  afterAll(async () => {
    await app.close();
  });

  it('uses scrypt with unique random salts and rejects malformed hashes', async () => {
    const h1 = await hashPassword('MySecretPass!1');
    const h2 = await hashPassword('MySecretPass!1');
    expect(h1).toMatch(/^scrypt:[0-9a-f]{32}:[0-9a-f]{128}$/);
    expect(h1).not.toBe(h2);
    expect(await verifyPassword('MySecretPass!1', h1)).toBe(true);
    expect(await verifyPassword('WrongPass', h1)).toBe(false);
    expect(await verifyPassword('MySecretPass!1', 'bcrypt:invalid:hash')).toBe(false);
    expect(await verifyPassword('MySecretPass!1', 'scrypt::')).toBe(false);
  });

  it('rejects disabled users and non-access JWTs', async () => {
    await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email: 'sec-disabled@example.com', password: 'StrongPass!2026' })
      .expect(401);

    const wrongTypeJwt = jwt.sign(
      { sub: adminAId, email: 'sec-admin-a@example.com', type: 'refresh' },
      process.env.JWT_ACCESS_SECRET!,
      { algorithm: 'HS256', expiresIn: 60 },
    );

    await request(app.getHttpServer())
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${wrongTypeJwt}`)
      .expect(401);

    await request(app.getHttpServer())
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${adminAToken}`)
      .expect(200);
  });

  it('rotates refresh tokens and revokes all user sessions on token reuse', async () => {
    const rotateRes = await request(app.getHttpServer())
      .post('/api/v1/auth/refresh')
      .send({ refresh_token: adminARefresh })
      .expect(200);

    const rotatedToken = rotateRes.body.refresh_token as string;
    expect(rotatedToken).toBeTruthy();
    expect(rotatedToken).not.toBe(adminARefresh);

    // Reusing the already-rotated refresh token must trigger reuse revocation
    const reuseRes = await request(app.getHttpServer())
      .post('/api/v1/auth/refresh')
      .send({ refresh_token: adminARefresh })
      .expect(401);
    expect(reuseRes.body.code).toBe('TOKEN_REVOKED');

    // Even the newly rotated token for this user must now be revoked
    await request(app.getHttpServer())
      .post('/api/v1/auth/refresh')
      .send({ refresh_token: rotatedToken })
      .expect(401);
  });

  it('enforces login rate limiting (429 RATE_LIMITED)', async () => {
    rateLimiter.reset();
    for (let i = 0; i < 5; i++) {
      await request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .send({ email: 'brute@example.com', password: 'wrong' })
        .expect(401);
    }
    const blocked = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email: 'brute@example.com', password: 'wrong' })
      .expect(429);
    expect(blocked.body.code).toBe('RATE_LIMITED');
    rateLimiter.reset();
  });

  it('enforces strict RBAC across admin, incident_lead, and engineer roles', async () => {
    // Engineer cannot create services, ingestion keys, transition state, or submit reviews
    await request(app.getHttpServer())
      .post(`/api/v1/projects/${projAId}/services`)
      .set('Authorization', `Bearer ${engineerAToken}`)
      .send({ slug: 'billing', display_name: 'Billing', environment: 'simulation' })
      .expect(403);

    await request(app.getHttpServer())
      .post(`/api/v1/projects/${projAId}/ingestion-keys`)
      .set('Authorization', `Bearer ${engineerAToken}`)
      .send({ name: 'eng-key' })
      .expect(403);

    await request(app.getHttpServer())
      .patch(`/api/v1/incidents/${incidentAId}/state`)
      .set('Authorization', `Bearer ${engineerAToken}`)
      .send({ state: 'INVESTIGATING', expected_version: 1 })
      .expect(403);

    await request(app.getHttpServer())
      .post(`/api/v1/incidents/${incidentAId}/reviews`)
      .set('Authorization', `Bearer ${engineerAToken}`)
      .send({ decision: 'accept', reason: 'Should fail', incident_version: 1 })
      .expect(403);

    // Incident lead cannot create admin-only resources (services, ingestion keys)
    await request(app.getHttpServer())
      .post(`/api/v1/projects/${projAId}/services`)
      .set('Authorization', `Bearer ${leadAToken}`)
      .send({ slug: 'billing', display_name: 'Billing', environment: 'simulation' })
      .expect(403);

    await request(app.getHttpServer())
      .post(`/api/v1/projects/${projAId}/ingestion-keys`)
      .set('Authorization', `Bearer ${leadAToken}`)
      .send({ name: 'lead-key' })
      .expect(403);

    // Incident lead CAN transition incident state
    await request(app.getHttpServer())
      .patch(`/api/v1/incidents/${incidentAId}/state`)
      .set('Authorization', `Bearer ${leadAToken}`)
      .send({ state: 'INVESTIGATING', expected_version: 1 })
      .expect(200);
  });

  it('enforces cross-tenant project_id isolation even with guessed UUIDs', async () => {
    await request(app.getHttpServer())
      .get(`/api/v1/projects/${projAId}/incidents`)
      .set('Authorization', `Bearer ${adminBToken}`)
      .expect(403);

    await request(app.getHttpServer())
      .get(`/api/v1/incidents/${incidentAId}`)
      .set('Authorization', `Bearer ${adminBToken}`)
      .expect(403);

    await request(app.getHttpServer())
      .patch(`/api/v1/incidents/${incidentAId}/state`)
      .set('Authorization', `Bearer ${adminBToken}`)
      .send({ state: 'DISMISSED', expected_version: 2 })
      .expect(403);

    await request(app.getHttpServer())
      .get(`/api/v1/projects/${projAId}/services`)
      .set('Authorization', `Bearer ${adminBToken}`)
      .expect(403);

    await request(app.getHttpServer())
      .get(`/api/v1/projects/${projAId}/audit`)
      .set('Authorization', `Bearer ${adminBToken}`)
      .expect(403);

    await request(app.getHttpServer())
      .get(`/api/v1/projects/${projAId}/ingestion-keys`)
      .set('Authorization', `Bearer ${adminBToken}`)
      .expect(403);
  });

  it('hashes ingestion keys, never leaks raw secret on list, and enforces revocation', async () => {
    const createRes = await request(app.getHttpServer())
      .post(`/api/v1/projects/${projAId}/ingestion-keys`)
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({ name: 'audit-ingest-key' })
      .expect(201);

    const rawKey = createRes.body.key as string;
    const keyId = createRes.body.id as string;
    expect(rawKey).toMatch(/^iqk_/);

    const stored = db.ingestionKeys.find((k) => k.id === keyId)!;
    expect(stored.key_hash).toBe(createHash('sha256').update(rawKey).digest('hex'));
    expect(stored.key_hash).not.toBe(rawKey);

    const listRes = await request(app.getHttpServer())
      .get(`/api/v1/projects/${projAId}/ingestion-keys`)
      .set('Authorization', `Bearer ${adminAToken}`)
      .expect(200);
    expect(listRes.body.items[0].key).toBeUndefined();
    expect(listRes.body.items[0].key_hash).toBeUndefined();

    // Revoke key
    await request(app.getHttpServer())
      .delete(`/api/v1/projects/${projAId}/ingestion-keys/${keyId}`)
      .set('Authorization', `Bearer ${adminAToken}`)
      .expect(200);

    expect(db.ingestionKeys.find((k) => k.id === keyId)?.revoked_at).toBeTruthy();
  });

  it('rejects SQL injection attempts and invalid UUIDs safely', async () => {
    // Invalid UUIDs rejected before SQL execution
    await request(app.getHttpServer())
      .get(`/api/v1/projects/' OR '1'='1/incidents`)
      .set('Authorization', `Bearer ${adminAToken}`)
      .expect(400);

    // Search parameter with SQL injection string is treated as literal filter
    const res = await request(app.getHttpServer())
      .get(`/api/v1/projects/${projAId}/incidents`)
      .query({ search: "' OR 1=1; DROP TABLE platform.incidents; --" })
      .set('Authorization', `Bearer ${adminAToken}`)
      .expect(200);
    expect(res.body.items).toEqual([]);
  });

  it('redacts secrets, tokens, and PII in telemetry payloads', () => {
    const redactedText = redactText(
      'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig1234567890 sk-proj-secretkey1234567890 iqk_abcdefghijklmno password=supersecret email user@example.com ssn 123-45-6789',
    );
    expect(redactedText).not.toContain('sig1234567890');
    expect(redactedText).not.toContain('sk-proj-secretkey1234567890');
    expect(redactedText).not.toContain('iqk_abcdefghijklmno');
    expect(redactedText).not.toContain('supersecret');
    expect(redactedText).not.toContain('user@example.com');
    expect(redactedText).not.toContain('123-45-6789');

    const payload = redactTelemetryPayload({
      message: 'Auth failed for alice@example.com with Bearer tok_secret123456',
      attributes: {
        api_key: 'sk-1234567890abcdef1234',
        credit_card: '4111-1111-1111-1111',
        safe_field: 'ok',
      },
    }) as Record<string, unknown>;
    expect(payload.message).not.toContain('alice@example.com');
    expect(payload.message).not.toContain('tok_secret123456');
    const attrs = payload.attributes as Record<string, unknown>;
    expect(attrs.api_key).toBe('[REDACTED]');
    expect(attrs.credit_card).toBe('[REDACTED]');
    expect(attrs.safe_field).toBe('ok');
  });
});

describe('Security & Reliability Audit: Investigations, Reports, Knowledge, Ingestion & Internal JWT', () => {
  let app: INestApplication;

  const wsAId = randomUUID();
  const wsBId = randomUUID();
  const projAId = randomUUID();
  const projBId = randomUUID();
  const adminAId = randomUUID();
  const adminBId = randomUUID();
  const incAId = randomUUID();
  const invCompletedId = randomUUID();
  const invQueuedId = randomUUID();
  const evAId = randomUUID();

  let adminAToken = '';
  let adminBToken = '';
  const revokedIngestKey = 'iqk_revoked_test_key_000000000001';
  const expiredIngestKey = 'iqk_expired_test_key_000000000002';
  const noScopeIngestKey = 'iqk_noscope_test_key_000000000003';

  const qr = (rows: QueryResultRow[]): QueryResult<QueryResultRow> => ({
    rows,
    rowCount: rows.length,
    command: 'SELECT',
    oid: 0,
    fields: [],
  });

  const mockDb = {
    query: jest.fn(async (sql: string, params: unknown[] = []): Promise<QueryResult<QueryResultRow>> => {
      const q = sql.replace(/\s+/g, ' ').trim();

      // ProjectRbacGuard
      if (q.includes('FROM platform.projects p JOIN platform.memberships m')) {
        const [pid, uid] = params as [string, string];
        if (pid === projAId && uid === adminAId) {
          return qr([{ project_id: projAId, workspace_id: wsAId, role: 'admin' }]);
        }
        if (pid === projBId && uid === adminBId) {
          return qr([{ project_id: projBId, workspace_id: wsBId, role: 'admin' }]);
        }
        return qr([]);
      }
      if (q.includes('FROM platform.incidents i JOIN platform.projects p')) {
        const [iid, uid] = params as [string, string];
        if (iid === incAId && uid === adminAId) {
          return qr([{ project_id: projAId, workspace_id: wsAId, role: 'admin' }]);
        }
        return qr([]);
      }
      if (q.includes('FROM platform.investigations inv JOIN platform.projects p')) {
        const [invId, uid] = params as [string, string];
        if ((invId === invCompletedId || invId === invQueuedId) && uid === adminAId) {
          return qr([{ project_id: projAId, workspace_id: wsAId, role: 'admin' }]);
        }
        return qr([]);
      }

      // IngestionKeyGuard
      if (q.includes('FROM platform.ingestion_keys WHERE key_hash = $1')) {
        const [hash] = params as [string];
        if (hash === createHash('sha256').update(revokedIngestKey).digest('hex')) {
          return qr([{ id: randomUUID(), project_id: projAId, scopes: ['telemetry:write'], expires_at: null, revoked_at: new Date().toISOString() }]);
        }
        if (hash === createHash('sha256').update(expiredIngestKey).digest('hex')) {
          return qr([{ id: randomUUID(), project_id: projAId, scopes: ['telemetry:write'], expires_at: new Date(Date.now() - 60_000).toISOString(), revoked_at: null }]);
        }
        if (hash === createHash('sha256').update(noScopeIngestKey).digest('hex')) {
          return qr([{ id: randomUUID(), project_id: projAId, scopes: ['telemetry:read'], expires_at: null, revoked_at: null }]);
        }
        return qr([]);
      }

      // Knowledge search
      if (q.includes('FROM platform.chunks c')) {
        const [pid] = params as [string];
        if (pid === projAId) {
          return qr([{
            id: randomUUID(),
            project_id: projAId,
            source_id: randomUUID(),
            revision_id: randomUUID(),
            service_slug: 'payment',
            source_type: 'runbook',
            path: 'runbooks/payment.md',
            line_start: 1,
            line_end: 10,
            symbol: null,
            heading: 'Payment 503',
            text_hash: 'abc123',
            text: 'Payment 503 runbook',
            score: 0.9,
          }]);
        }
        return qr([]);
      }

      // Internal context / incident / evidence
      if (q.includes('FROM platform.investigations WHERE id = $1 AND project_id = $2')) {
        const [invId, pid] = params as [string, string];
        if (invId === invCompletedId && pid === projAId) {
          return qr([{
            id: invCompletedId,
            project_id: projAId,
            incident_id: incAId,
            attempt: 1,
            state: 'SUCCEEDED',
            stage: 'completed',
            config_hash: 'h',
            input_window: { start: new Date().toISOString(), end: new Date().toISOString() },
            pinned_revisions: [],
            model_id: 'fixture-v1',
            prompt_version: 'v1',
            provider_mode: 'fixture',
            langfuse_trace_id: null,
            token_usage: null,
            latency_ms: 10,
            error_message: null,
            created_by: adminAId,
            started_at: new Date().toISOString(),
            finished_at: new Date().toISOString(),
            created_at: new Date().toISOString(),
          }]);
        }
        return qr([]);
      }

      if (q.includes('FROM platform.evidence WHERE investigation_id = $1 AND project_id = $2')) {
        const [invId, pid] = params as [string, string];
        if (invId === invCompletedId && pid === projAId) {
          return qr([{
            id: evAId,
            project_id: projAId,
            investigation_id: invCompletedId,
            local_id: 'E1',
            kind: 'log_event',
            source_ref: 'evt-1',
            source_revision: null,
            excerpt: '503 Service Unavailable',
            content_hash: 'hash1',
            created_at: new Date().toISOString(),
          }]);
        }
        return qr([]);
      }

      if (q.includes('FROM platform.incidents WHERE id = $1 AND project_id = $2')) {
        const [iid, pid] = params as [string, string];
        if (iid === incAId && pid === projAId) {
          return qr([{
            id: incAId,
            project_id: projAId,
            fingerprint: 'fp-a',
            title: 'Payment 503',
            state: 'INVESTIGATING',
            severity: 'critical',
            origin: 'detector',
            affected_services: ['payment'],
            occurrence_count: 3,
            version: 1,
            opened_at: new Date().toISOString(),
            last_seen_at: new Date().toISOString(),
            resolved_at: null,
          }]);
        }
        return qr([]);
      }

      if (q.includes("state IN ('QUEUED', 'RUNNING')")) {
        return qr([{ id: invQueuedId, state: 'QUEUED' }]);
      }

      return qr([]);
    }),
    withTransaction: jest.fn(async (fn: (client: PoolClient) => Promise<unknown>) => {
      const client = { query: mockDb.query } as unknown as PoolClient;
      return fn(client);
    }),
    ping: jest.fn(async () => true),
  };

  beforeAll(async () => {
    process.env.JWT_ACCESS_SECRET = 'sec-audit-access-secret';
    process.env.INTERNAL_SERVICE_JWT_SECRET = 'sec-audit-internal-secret';

    const moduleRef = await Test.createTestingModule({
      imports: [
        DatabaseModule,
        AuditModule,
        AuthModule,
        IncidentsModule,
        InvestigationsModule,
        ReportsModule,
        KnowledgeModule,
        TelemetryModule,
        InternalModule,
      ],
    })
      .overrideProvider(DatabaseService)
      .useValue(mockDb)
      .compile();

    app = moduleRef.createNestApplication();
    app.useGlobalFilters(new ApiErrorFilter());
    await app.init();

    adminAToken = jwt.sign(
      { sub: adminAId, email: 'admin-a@example.com', type: 'access' },
      process.env.JWT_ACCESS_SECRET!,
      { algorithm: 'HS256', expiresIn: 300 },
    );
    adminBToken = jwt.sign(
      { sub: adminBId, email: 'admin-b@example.com', type: 'access' },
      process.env.JWT_ACCESS_SECRET!,
      { algorithm: 'HS256', expiresIn: 300 },
    );
  });

  afterAll(async () => {
    await app.close();
  });

  it('rejects path traversal and file:// URIs in knowledge source creation', async () => {
    for (const badUri of [
      '../../etc/passwd',
      'runbooks/../../../secret.txt',
      'runbooks\\..\\..\\secret.txt',
      'file:///etc/passwd',
      'runbooks/bad\0.md',
    ]) {
      const res = await request(app.getHttpServer())
        .post(`/api/v1/projects/${projAId}/sources`)
        .set('Authorization', `Bearer ${adminAToken}`)
        .send({ type: 'runbook', uri: badUri, display_name: 'Bad Source' })
        .expect(400);
      expect(res.body.code).toBe('VALIDATION_ERROR');
    }
  });

  it('enforces cross-tenant isolation on evidence, reports, and knowledge search', async () => {
    await request(app.getHttpServer())
      .get(`/api/v1/investigations/${invCompletedId}/evidence/${evAId}`)
      .set('Authorization', `Bearer ${adminBToken}`)
      .expect(403);

    await request(app.getHttpServer())
      .get(`/api/v1/incidents/${incAId}/report?format=json`)
      .set('Authorization', `Bearer ${adminBToken}`)
      .expect(403);

    await request(app.getHttpServer())
      .get(`/api/v1/projects/${projAId}/knowledge/search?q=payment`)
      .set('Authorization', `Bearer ${adminBToken}`)
      .expect(403);
  });

  it('rejects concurrent investigation with 409 ACTIVE_INVESTIGATION_EXISTS and blocks invalid provider_mode', async () => {
    const badProvider = await request(app.getHttpServer())
      .post(`/api/v1/incidents/${incAId}/investigations`)
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({ provider_mode: 'anthropic' })
      .expect(400);
    expect(badProvider.body.code).toBe('VALIDATION_ERROR');

    const conflict = await request(app.getHttpServer())
      .post(`/api/v1/incidents/${incAId}/investigations`)
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({ provider_mode: 'fixture' })
      .expect(409);
    expect(conflict.body.code).toBe('ACTIVE_INVESTIGATION_EXISTS');
  });

  it('enforces completed investigation immutability on cancel', async () => {
    const res = await request(app.getHttpServer())
      .post(`/api/v1/investigations/${invCompletedId}/cancel`)
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({ reason: 'Try mutating completed investigation' })
      .expect(409);
    expect(res.body.code).toBe('INVALID_STATE_TRANSITION');
  });

  it('enforces ingestion key revocation, expiry, and scope checks', async () => {
    const revokedRes = await request(app.getHttpServer())
      .post('/api/v1/telemetry/logs')
      .set('x-ingestion-key', revokedIngestKey)
      .send({ events: [] })
      .expect(401);
    expect(revokedRes.body.code).toBe('REVOKED_INGESTION_KEY');

    const expiredRes = await request(app.getHttpServer())
      .post('/api/v1/telemetry/logs')
      .set('x-ingestion-key', expiredIngestKey)
      .send({ events: [] })
      .expect(401);
    expect(expiredRes.body.code).toBe('EXPIRED_INGESTION_KEY');

    const noScopeRes = await request(app.getHttpServer())
      .post('/api/v1/telemetry/logs')
      .set('x-ingestion-key', noScopeIngestKey)
      .send({ events: [] })
      .expect(403);
    expect(noScopeRes.body.code).toBe('INSUFFICIENT_SCOPE');
  });

  it('enforces InternalJwtGuard HS256 signature, expiry, audience, role, and scope', async () => {
    const secret = process.env.INTERNAL_SERVICE_JWT_SECRET!;
    const url = `/internal/v1/projects/${projAId}/chunks/search?q=payment`;

    // Missing token -> 401
    await request(app.getHttpServer()).get(url).expect(401);

    // Wrong secret -> 401
    const badSig = jwt.sign(
      { sub: 'ai-engine', aud: 'platform-api', role: 'internal_service', scope: 'knowledge:search' },
      'wrong-secret',
      { algorithm: 'HS256', expiresIn: 60 },
    );
    await request(app.getHttpServer()).get(url).set('Authorization', `Bearer ${badSig}`).expect(401);

    // Expired -> 401 TOKEN_EXPIRED
    const expired = jwt.sign(
      { sub: 'ai-engine', aud: 'platform-api', role: 'internal_service', scope: 'knowledge:search' },
      secret,
      { algorithm: 'HS256', expiresIn: -10 },
    );
    const expRes = await request(app.getHttpServer()).get(url).set('Authorization', `Bearer ${expired}`).expect(401);
    expect(expRes.body.code).toBe('TOKEN_EXPIRED');

    // Wrong audience -> 403
    const badAud = jwt.sign(
      { sub: 'ai-engine', aud: 'wrong-aud', role: 'internal_service', scope: 'knowledge:search' },
      secret,
      { algorithm: 'HS256', expiresIn: 60 },
    );
    await request(app.getHttpServer()).get(url).set('Authorization', `Bearer ${badAud}`).expect(403);

    // Wrong role -> 403
    const badRole = jwt.sign(
      { sub: 'ai-engine', aud: 'platform-api', role: 'engineer', scope: 'knowledge:search' },
      secret,
      { algorithm: 'HS256', expiresIn: 60 },
    );
    await request(app.getHttpServer()).get(url).set('Authorization', `Bearer ${badRole}`).expect(403);

    // Missing required scope -> 403
    const badScope = jwt.sign(
      { sub: 'ai-engine', aud: 'platform-api', role: 'internal_service', scope: 'other:read' },
      secret,
      { algorithm: 'HS256', expiresIn: 60 },
    );
    await request(app.getHttpServer()).get(url).set('Authorization', `Bearer ${badScope}`).expect(403);

    // Valid internal JWT -> 200
    const valid = jwt.sign(
      { sub: 'ai-engine', aud: 'platform-api', role: 'internal_service', scope: 'knowledge:search' },
      secret,
      { algorithm: 'HS256', expiresIn: 60 },
    );
    const okRes = await request(app.getHttpServer()).get(url).set('Authorization', `Bearer ${valid}`).expect(200);
    expect(okRes.body.items).toHaveLength(1);
    expect(okRes.body.items[0].project_id).toBe(projAId);
  });
});
