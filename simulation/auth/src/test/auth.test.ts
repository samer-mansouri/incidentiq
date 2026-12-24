import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import {
  createInMemorySimDb,
  createLogger,
  DEMO_USERS,
  httpJson,
  seedSimulationData
} from '@incidentiq/sim-shared';
import { createAuthServer } from '../app.js';

describe('sim-auth HTTP service', () => {
  const db = createInMemorySimDb();
  const logger = createLogger('sim-auth', { stream: { write: () => true } });
  const server = createAuthServer({ db, logger });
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
});
