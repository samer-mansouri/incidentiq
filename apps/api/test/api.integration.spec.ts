import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { hashPassword } from '../src/auth/password';
import { RateLimiterService } from '../src/auth/rate-limiter.service';
import { ApiErrorFilter } from '../src/common/api-error.filter';
import {
  validateApiError,
  validateCursorPage,
  validateIncident,
} from '../src/common/contracts';
import { DatabaseService } from '../src/database/database.service';
import { InMemoryDatabaseService } from './in-memory-db';

describe('Platform API Integration', () => {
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
  const adminBId = randomUUID();

  let adminAToken = '';
  let adminARefresh = '';
  let leadAToken = '';
  let engineerAToken = '';
  let adminBToken = '';

  beforeAll(async () => {
    process.env.LOGIN_RATE_LIMIT_MAX = '5';
    process.env.LOGIN_RATE_LIMIT_WINDOW_MS = '60000';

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

    const pwHash = await hashPassword('Password123!');
    db.users.push(
      {
        id: adminAId,
        email: 'admin-a@example.com',
        password_hash: pwHash,
        status: 'active',
        created_at: new Date().toISOString(),
      },
      {
        id: leadAId,
        email: 'lead-a@example.com',
        password_hash: pwHash,
        status: 'active',
        created_at: new Date().toISOString(),
      },
      {
        id: engineerAId,
        email: 'eng-a@example.com',
        password_hash: pwHash,
        status: 'active',
        created_at: new Date().toISOString(),
      },
      {
        id: adminBId,
        email: 'admin-b@example.com',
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
        capabilities: [],
        created_at: new Date().toISOString(),
      },
      {
        id: randomUUID(),
        user_id: leadAId,
        workspace_id: wsAId,
        role: 'incident_lead',
        capabilities: [],
        created_at: new Date().toISOString(),
      },
      {
        id: randomUUID(),
        user_id: engineerAId,
        workspace_id: wsAId,
        role: 'engineer',
        capabilities: [],
        created_at: new Date().toISOString(),
      },
      {
        id: randomUUID(),
        user_id: adminBId,
        workspace_id: wsBId,
        role: 'admin',
        capabilities: [],
        created_at: new Date().toISOString(),
      },
    );

    db.projects.push(
      {
        id: projAId,
        workspace_id: wsAId,
        name: 'Project Alpha',
        slug: 'alpha',
        environment: 'simulation',
        settings_version: 1,
        created_at: new Date().toISOString(),
      },
      {
        id: projBId,
        workspace_id: wsBId,
        name: 'Project Beta',
        slug: 'beta',
        environment: 'simulation',
        settings_version: 1,
        created_at: new Date().toISOString(),
      },
    );
  });

  afterAll(async () => {
    await app.close();
  });

  describe('Health & ApiError contract', () => {
    it('serves /health, /api/v1/health, and /ready (200 and 503)', async () => {
      const h1 = await request(app.getHttpServer()).get('/health').expect(200);
      expect(h1.body).toEqual({ status: 'ok', service: 'platform-api' });
      expect(h1.headers['x-correlation-id']).toBeTruthy();

      await request(app.getHttpServer()).get('/api/v1/health').expect(200);

      const r1 = await request(app.getHttpServer()).get('/ready').expect(200);
      expect(r1.body).toEqual({ status: 'ok', database: 'connected' });

      db.healthy = false;
      const r2 = await request(app.getHttpServer()).get('/ready').expect(503);
      expect(validateApiError(r2.body)).toBe(true);
      expect(r2.body.code).toBe('DATABASE_UNAVAILABLE');
      db.healthy = true;
    });

    it('formats auth errors strictly matching api-error.schema.json', async () => {
      const res = await request(app.getHttpServer())
        .get('/api/v1/auth/me')
        .set('x-correlation-id', 'corr-test-123')
        .expect(401);

      expect(validateApiError(res.body)).toBe(true);
      expect(res.body.correlation_id).toBe('corr-test-123');
      expect(res.headers['x-correlation-id']).toBe('corr-test-123');
    });
  });

  describe('Auth, session rotation, revocation & rate limiting', () => {
    it('logs in users, returns /auth/me, and rotates refresh tokens', async () => {
      const loginA = await request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .send({ email: 'ADMIN-A@example.com', password: 'Password123!' })
        .expect(200);

      expect(loginA.body.access_token).toBeTruthy();
      expect(loginA.body.refresh_token).toBeTruthy();
      adminAToken = loginA.body.access_token;
      adminARefresh = loginA.body.refresh_token;

      const me = await request(app.getHttpServer())
        .get('/api/v1/auth/me')
        .set('Authorization', `Bearer ${adminAToken}`)
        .expect(200);
      expect(me.body.id).toBe(adminAId);
      expect(me.body.memberships).toHaveLength(1);
      expect(me.body.memberships[0].role).toBe('admin');

      // Rotate refresh token
      const refreshed = await request(app.getHttpServer())
        .post('/api/v1/auth/refresh')
        .send({ refresh_token: adminARefresh })
        .expect(200);
      expect(refreshed.body.refresh_token).not.toBe(adminARefresh);

      // Reusing old rotated refresh token fails with 401 TOKEN_REVOKED
      const reuse = await request(app.getHttpServer())
        .post('/api/v1/auth/refresh')
        .send({ refresh_token: adminARefresh })
        .expect(401);
      expect(validateApiError(reuse.body)).toBe(true);
      expect(reuse.body.code).toBe('TOKEN_REVOKED');

      // Re-login all test users cleanly
      const reAdminA = await request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .send({ email: 'admin-a@example.com', password: 'Password123!' })
        .expect(200);
      adminAToken = reAdminA.body.access_token;
      adminARefresh = reAdminA.body.refresh_token;

      const reLeadA = await request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .send({ email: 'lead-a@example.com', password: 'Password123!' })
        .expect(200);
      leadAToken = reLeadA.body.access_token;

      const reEngA = await request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .send({ email: 'eng-a@example.com', password: 'Password123!' })
        .expect(200);
      engineerAToken = reEngA.body.access_token;

      const reAdminB = await request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .send({ email: 'admin-b@example.com', password: 'Password123!' })
        .expect(200);
      adminBToken = reAdminB.body.access_token;
    });

    it('revokes refresh session on logout', async () => {
      const login = await request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .send({ email: 'eng-a@example.com', password: 'Password123!' })
        .expect(200);

      await request(app.getHttpServer())
        .post('/api/v1/auth/logout')
        .send({ refresh_token: login.body.refresh_token })
        .expect(200);

      const refreshAfterLogout = await request(app.getHttpServer())
        .post('/api/v1/auth/refresh')
        .send({ refresh_token: login.body.refresh_token })
        .expect(401);
      expect(refreshAfterLogout.body.code).toBe('TOKEN_REVOKED');
    });

    it('rate-limits repeated login attempts with 429', async () => {
      rateLimiter.reset();
      for (let i = 0; i < 5; i++) {
        await request(app.getHttpServer())
          .post('/api/v1/auth/login')
          .send({ email: 'ratelimit@example.com', password: 'wrong' })
          .expect(401);
      }
      const blocked = await request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .send({ email: 'ratelimit@example.com', password: 'wrong' })
        .expect(429);
      expect(validateApiError(blocked.body)).toBe(true);
      expect(blocked.body.code).toBe('RATE_LIMITED');
      rateLimiter.reset();
    });
  });

  describe('Project-scoped RBAC, services & ingestion keys', () => {
    let createdKeyId = '';

    it('lists only projects the user belongs to', async () => {
      const resA = await request(app.getHttpServer())
        .get('/api/v1/projects')
        .set('Authorization', `Bearer ${engineerAToken}`)
        .expect(200);
      expect(resA.body.items).toHaveLength(1);
      expect(resA.body.items[0].id).toBe(projAId);

      const resB = await request(app.getHttpServer())
        .get('/api/v1/projects')
        .set('Authorization', `Bearer ${adminBToken}`)
        .expect(200);
      expect(resB.body.items).toHaveLength(1);
      expect(resB.body.items[0].id).toBe(projBId);
    });

    it('enforces admin role for services and ingestion keys', async () => {
      // Engineer blocked from creating service
      await request(app.getHttpServer())
        .post(`/api/v1/projects/${projAId}/services`)
        .set('Authorization', `Bearer ${engineerAToken}`)
        .send({
          slug: 'checkout-service',
          display_name: 'Checkout Service',
          environment: 'simulation',
        })
        .expect(403);

      // Lead blocked from creating ingestion key
      await request(app.getHttpServer())
        .post(`/api/v1/projects/${projAId}/ingestion-keys`)
        .set('Authorization', `Bearer ${leadAToken}`)
        .send({ name: 'collector-key' })
        .expect(403);

      // Admin creates service
      const svc = await request(app.getHttpServer())
        .post(`/api/v1/projects/${projAId}/services`)
        .set('Authorization', `Bearer ${adminAToken}`)
        .send({
          slug: 'checkout-service',
          display_name: 'Checkout Service',
          environment: 'simulation',
        })
        .expect(201);
      expect(svc.body.slug).toBe('checkout-service');

      // Engineer can read services in their own project
      const listSvc = await request(app.getHttpServer())
        .get(`/api/v1/projects/${projAId}/services`)
        .set('Authorization', `Bearer ${engineerAToken}`)
        .expect(200);
      expect(listSvc.body.items).toHaveLength(1);

      // Admin creates ingestion key (secret shown once)
      const keyRes = await request(app.getHttpServer())
        .post(`/api/v1/projects/${projAId}/ingestion-keys`)
        .set('Authorization', `Bearer ${adminAToken}`)
        .send({ name: 'sim-otel' })
        .expect(201);
      expect(keyRes.body.key).toMatch(/^iqk_/);
      expect(keyRes.body.key_prefix).toBe(keyRes.body.key.slice(0, 12));
      createdKeyId = keyRes.body.id;

      // Listing keys never returns key_hash or plaintext key
      const listKeys = await request(app.getHttpServer())
        .get(`/api/v1/projects/${projAId}/ingestion-keys`)
        .set('Authorization', `Bearer ${adminAToken}`)
        .expect(200);
      expect(listKeys.body.items[0].key).toBeUndefined();
      expect(listKeys.body.items[0].key_hash).toBeUndefined();

      // Admin revokes key
      const delRes = await request(app.getHttpServer())
        .delete(`/api/v1/projects/${projAId}/ingestion-keys/${createdKeyId}`)
        .set('Authorization', `Bearer ${adminAToken}`)
        .expect(200);
      expect(delRes.body.revoked_at).toBeTruthy();
    });

    it('blocks cross-project access even with guessed IDs', async () => {
      // Admin B tries to access Project A services, keys, incidents, and audit
      await request(app.getHttpServer())
        .get(`/api/v1/projects/${projAId}/services`)
        .set('Authorization', `Bearer ${adminBToken}`)
        .expect(403);

      await request(app.getHttpServer())
        .post(`/api/v1/projects/${projAId}/ingestion-keys`)
        .set('Authorization', `Bearer ${adminBToken}`)
        .send({ name: 'hijack' })
        .expect(403);

      await request(app.getHttpServer())
        .get(`/api/v1/projects/${projAId}/incidents`)
        .set('Authorization', `Bearer ${adminBToken}`)
        .expect(403);

      await request(app.getHttpServer())
        .get(`/api/v1/projects/${projAId}/audit`)
        .set('Authorization', `Bearer ${adminBToken}`)
        .expect(403);
    });
  });

  describe('Incident lifecycle, idempotency, state machine, 409 conflicts & audit', () => {
    let incidentId = '';

    it('creates incident with Idempotency-Key and detects payload conflicts', async () => {
      const payload = {
        title: 'High 5xx rate in checkout-service',
        fingerprint: 'checkout-5xx-spike',
        severity: 'high',
        affected_services: ['checkout-service'],
      };

      const res1 = await request(app.getHttpServer())
        .post(`/api/v1/projects/${projAId}/incidents`)
        .set('Authorization', `Bearer ${engineerAToken}`)
        .set('Idempotency-Key', 'idem-inc-1')
        .send(payload)
        .expect(201);

      expect(validateIncident(res1.body)).toBe(true);
      expect(res1.body.state).toBe('OPEN');
      expect(res1.body.version).toBe(1);
      incidentId = res1.body.id;

      // Replay with same key + same payload returns identical response
      const res2 = await request(app.getHttpServer())
        .post(`/api/v1/projects/${projAId}/incidents`)
        .set('Authorization', `Bearer ${engineerAToken}`)
        .set('Idempotency-Key', 'idem-inc-1')
        .send(payload)
        .expect(201);
      expect(res2.body.id).toBe(incidentId);

      // Same key + different payload -> 409 IDEMPOTENCY_CONFLICT
      const conflict = await request(app.getHttpServer())
        .post(`/api/v1/projects/${projAId}/incidents`)
        .set('Authorization', `Bearer ${engineerAToken}`)
        .set('Idempotency-Key', 'idem-inc-1')
        .send({ ...payload, title: 'Different title' })
        .expect(409);
      expect(conflict.body.code).toBe('IDEMPOTENCY_CONFLICT');
    });

    it('lists incidents with filters and cursor pagination', async () => {
      await request(app.getHttpServer())
        .post(`/api/v1/projects/${projAId}/incidents`)
        .set('Authorization', `Bearer ${engineerAToken}`)
        .send({
          title: 'Payment timeout',
          fingerprint: 'payment-timeout',
          severity: 'critical',
          affected_services: ['payment-service'],
        })
        .expect(201);

      const page1 = await request(app.getHttpServer())
        .get(`/api/v1/projects/${projAId}/incidents?limit=1`)
        .set('Authorization', `Bearer ${engineerAToken}`)
        .expect(200);
      expect(validateCursorPage(page1.body)).toBe(true);
      expect(page1.body.items).toHaveLength(1);
      expect(page1.body.has_more).toBe(true);
      expect(page1.body.next_cursor).toBeTruthy();

      const page2 = await request(app.getHttpServer())
        .get(
          `/api/v1/projects/${projAId}/incidents?limit=1&cursor=${encodeURIComponent(page1.body.next_cursor)}`,
        )
        .set('Authorization', `Bearer ${engineerAToken}`)
        .expect(200);
      expect(page2.body.items).toHaveLength(1);
      expect(page2.body.items[0].id).not.toBe(page1.body.items[0].id);

      const filtered = await request(app.getHttpServer())
        .get(`/api/v1/projects/${projAId}/incidents?severity=critical&service=payment-service`)
        .set('Authorization', `Bearer ${engineerAToken}`)
        .expect(200);
      expect(filtered.body.items).toHaveLength(1);
      expect(filtered.body.items[0].fingerprint).toBe('payment-timeout');
    });

    it('isolates GET/PATCH/POST /incidents/:id across tenants', async () => {
      await request(app.getHttpServer())
        .get(`/api/v1/incidents/${incidentId}`)
        .set('Authorization', `Bearer ${adminBToken}`)
        .expect(403);

      await request(app.getHttpServer())
        .patch(`/api/v1/incidents/${incidentId}/state`)
        .set('Authorization', `Bearer ${adminBToken}`)
        .send({ state: 'INVESTIGATING', expected_version: 1 })
        .expect(403);
    });

    it('enforces lead-only state transitions, state machine, and 409 version conflicts', async () => {
      // Engineer cannot transition state
      await request(app.getHttpServer())
        .patch(`/api/v1/incidents/${incidentId}/state`)
        .set('Authorization', `Bearer ${engineerAToken}`)
        .send({ state: 'INVESTIGATING', expected_version: 1 })
        .expect(403);

      // Invalid transition OPEN -> RESOLVED -> 422
      const invalid = await request(app.getHttpServer())
        .patch(`/api/v1/incidents/${incidentId}/state`)
        .set('Authorization', `Bearer ${leadAToken}`)
        .send({ state: 'RESOLVED', expected_version: 1 })
        .expect(422);
      expect(invalid.body.code).toBe('INVALID_STATE_TRANSITION');

      // Valid transition OPEN -> INVESTIGATING
      const updated = await request(app.getHttpServer())
        .patch(`/api/v1/incidents/${incidentId}/state`)
        .set('Authorization', `Bearer ${leadAToken}`)
        .send({ state: 'INVESTIGATING', expected_version: 1 })
        .expect(200);
      expect(updated.body.state).toBe('INVESTIGATING');
      expect(updated.body.version).toBe(2);

      // Stale expected_version -> 409 VERSION_CONFLICT
      const conflict = await request(app.getHttpServer())
        .patch(`/api/v1/incidents/${incidentId}/state`)
        .set('Authorization', `Bearer ${leadAToken}`)
        .send({ state: 'REVIEW_REQUIRED', expected_version: 1 })
        .expect(409);
      expect(conflict.body.code).toBe('VERSION_CONFLICT');
    });

    it('validates reviews against review-decision.schema.json and enforces lead-only + version check', async () => {
      // Engineer blocked
      await request(app.getHttpServer())
        .post(`/api/v1/incidents/${incidentId}/reviews`)
        .set('Authorization', `Bearer ${engineerAToken}`)
        .send({
          decision: 'accept',
          reason: 'Looks accurate',
          expected_version: 2,
        })
        .expect(403);

      // Invalid schema (extra field) -> 400
      await request(app.getHttpServer())
        .post(`/api/v1/incidents/${incidentId}/reviews`)
        .set('Authorization', `Bearer ${leadAToken}`)
        .send({
          decision: 'accept',
          reason: 'Looks accurate',
          expected_version: 2,
          unexpected: true,
        })
        .expect(400);

      // Stale version -> 409
      await request(app.getHttpServer())
        .post(`/api/v1/incidents/${incidentId}/reviews`)
        .set('Authorization', `Bearer ${leadAToken}`)
        .send({
          decision: 'accept',
          reason: 'Looks accurate',
          expected_version: 1,
        })
        .expect(409);

      // Valid review -> 201
      const rev = await request(app.getHttpServer())
        .post(`/api/v1/incidents/${incidentId}/reviews`)
        .set('Authorization', `Bearer ${leadAToken}`)
        .send({
          decision: 'accept',
          reason: 'Root cause confirmed in telemetry',
          expected_version: 2,
        })
        .expect(201);
      expect(rev.body.decision).toBe('accept');
      expect(rev.body.incident_version).toBe(2);
    });

    it('records append-only audit trail for project actions', async () => {
      const auditRes = await request(app.getHttpServer())
        .get(`/api/v1/projects/${projAId}/audit`)
        .set('Authorization', `Bearer ${engineerAToken}`)
        .expect(200);

      expect(validateCursorPage(auditRes.body)).toBe(true);
      const actions = auditRes.body.items.map(
        (e: { action: string }) => e.action,
      );
      expect(actions).toEqual(
        expect.arrayContaining([
          'service.created',
          'ingestion_key.created',
          'ingestion_key.revoked',
          'incident.created',
          'incident.state_changed',
          'incident.review_submitted',
        ]),
      );
    });
  });
});
