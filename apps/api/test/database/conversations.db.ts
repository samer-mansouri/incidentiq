import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { NestExpressApplication } from '@nestjs/platform-express';
import * as jwt from 'jsonwebtoken';
import request from 'supertest';
import type { DatabaseService } from '../../src/database/database.service';
import { createTenant, SECRET, startApp, stopApp, type Tenant } from './support';

describe('conversations and investigation history on PostgreSQL', () => {
  let app: NestExpressApplication;
  let db: DatabaseService;
  let a: Tenant;
  let b: Tenant;
  let engine: http.Server;
  let engineStatus = 200;
  const received: Array<{ body: Record<string, unknown>; claims: jwt.JwtPayload }> = [];

  const as = (t: Tenant, method: 'get' | 'post', path: string) =>
    request(app.getHttpServer())[method](`/api/v1/${path}`).set('Authorization', `Bearer ${t.userToken}`);
  const start = async (t: Tenant) => (await as(t, 'post', `incidents/${t.incident}/conversations`).expect(201)).body.id as string;

  beforeAll(async () => {
    engine = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        received.push({
          body: JSON.parse(raw),
          claims: jwt.verify(String(req.headers.authorization).slice(7), SECRET, { audience: 'ai-engine' }) as jwt.JwtPayload,
        });
        res.writeHead(engineStatus, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          answer: 'Billing refused calls [E1].', evidence: [{ evidence_id: 'E1', kind: 'log_event', source_ref: 'evt-1', excerpt: 'refused', time: null, service: 'billing' }],
          tool_calls: [{ tool: 'search_logs', status: 'ok', summary: '1 result(s)' }], usage: { estimated_cost_usd: 0.09 },
        }));
      });
    });
    await new Promise<void>((resolve) => engine.listen(0, '127.0.0.1', resolve));
    process.env.AI_ENGINE_URL = `http://127.0.0.1:${(engine.address() as AddressInfo).port}`;
    ({ app, db } = await startApp());
    a = await createTenant(db, 'talk-a');
    b = await createTenant(db, 'talk-b');
  });
  afterEach(() => {
    engineStatus = 200;
    delete process.env.AI_PROVIDER;
  });
  afterAll(async () => {
    await stopApp(app, db, [a, b]);
    await new Promise((resolve) => engine.close(resolve));
  });

  it('stores the question and the cited answer in order, with redacted input', async () => {
    const id = await start(a);
    const path = `incidents/${a.incident}/conversations/${id}/messages`;
    const res = await as(a, 'post', path).send({ content: 'Why? password=hunter2222' }).expect(201);
    expect(res.body.user).toMatchObject({ seq: 1, role: 'user' });
    expect(res.body.assistant).toMatchObject({ seq: 2, role: 'assistant', content: 'Billing refused calls [E1].' });
    await as(a, 'post', path).send({ content: 'And then?' }).expect(201);

    const { body, claims } = received[received.length - 1]!;
    expect(claims).toMatchObject({ scope: 'conversations:answer', role: 'platform-api' });
    expect(body).toMatchObject({ project_id: a.project, conversation_id: id, provider_mode: 'fixture' });
    expect((body.history as unknown[]).length).toBe(2);
    expect(JSON.stringify(received)).not.toContain('hunter2222');
    const list = await as(a, 'get', path).expect(200);
    expect(list.body.items.map((m: { seq: number }) => m.seq)).toEqual([1, 2, 3, 4]);
    expect(list.body.items[1].evidence[0].evidence_id).toBe('E1');
  });

  it('gives a conversation session its own tools and no access to another incident or project', async () => {
    const id = await start(a);
    const token = (t: Tenant) =>
      jwt.sign({ sub: 'ai-engine', iss: 'incidentiq-ai-engine', aud: 'platform-api', scope: 'investigation:tools', project_id: t.project, session_id: id }, SECRET, { expiresIn: 60 });
    const tool = (t: Tenant) =>
      request(app.getHttpServer()).post(`/internal/v1/sessions/conversation/${id}/tools/search_logs`).set('Authorization', `Bearer ${token(t)}`).send({ args: {} });
    await tool(a).expect(200);
    await tool(b).expect(404);
    await as(b, 'get', `incidents/${a.incident}/conversations`).expect(403);
    await as(b, 'get', `incidents/${b.incident}/conversations/${id}/messages`).expect(404);
    await as(b, 'post', `incidents/${b.incident}/conversations/${id}/messages`).send({ content: 'x' }).expect(404);
  });

  it('refuses empty and overlapping questions, and reports an engine failure', async () => {
    const id = await start(a);
    const path = `incidents/${a.incident}/conversations/${id}/messages`;
    await as(a, 'post', path).send({ content: '  ' }).expect(400);
    await as(a, 'post', path).send({ content: 'x'.repeat(2001) }).expect(400);
    engineStatus = 500;
    const failed = await as(a, 'post', path).send({ content: 'Why?' }).expect(502);
    expect(failed.body.code).toBe('ANSWER_UNAVAILABLE');
    await as(a, 'post', path).send({ content: 'Why?' }).expect(409);
  });

  it('stops paid questions at the daily project budget, counting unknown outcomes', async () => {
    process.env.AI_PROVIDER = 'openai';
    const before = received.length;
    const first = await start(b);
    await as(b, 'post', `incidents/${b.incident}/conversations/${first}/messages`).send({ content: 'Why?' }).expect(201);
    const second = await start(b);
    const res = await as(b, 'post', `incidents/${b.incident}/conversations/${second}/messages`).send({ content: 'Why?' }).expect(429);
    expect(res.body.code).toBe('BUDGET_EXHAUSTED');
    expect(received.length).toBe(before + 1);
  });

  it('lists the steps of an investigation to its own project only', async () => {
    await db.query(
      `INSERT INTO platform.investigation_steps (project_id, investigation_id, seq, kind, stage, name, status, summary, evidence_ids, duration_ms, cost_usd)
       VALUES ($1, $2, 1, 'model', 'refinement', 'm', 'ok', 's', '{E1}', 5, 0.0012)`,
      [a.project, a.investigation],
    );
    const res = await as(a, 'get', `investigations/${a.investigation}/steps`).expect(200);
    expect(res.body.items).toEqual([expect.objectContaining({ seq: 1, kind: 'model', evidence_ids: ['E1'], cost_usd: 0.0012 })]);
    await as(b, 'get', `investigations/${a.investigation}/steps`).expect(403);
  });

  it('serves evaluation comparisons to project members only', async () => {
    const res = await as(a, 'get', `projects/${a.project}/evaluations/comparisons`).expect(200);
    expect(Array.isArray(res.body.items)).toBe(true);
    await as(b, 'get', `projects/${a.project}/evaluations/comparisons`).expect(403);
  });
});
