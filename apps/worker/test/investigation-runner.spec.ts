import * as http from 'node:http';
import { randomUUID } from 'node:crypto';
import { DetectionRepository } from '../src/detection/detection.repository';
import type { DetectionDb, DetectionDbClient, QueryResultLike } from '../src/detection/detection.types';
import { InvestigationHandler } from '../src/detection/investigation.handler';

class MockWorkerDb implements DetectionDb {
  investigationState = 'QUEUED';
  incidentState = 'INVESTIGATING';
  pinnedProviderMode: 'fixture' | 'openai' | null = null;
  pinnedModelId: string | null = null;
  tokenUsage: Record<string, unknown> | null = null;
  errorMessage: string | null = null;
  auditActions: string[] = [];

  async query<T = Record<string, unknown>>(
    text: string,
    params: unknown[] = [],
  ): Promise<QueryResultLike<T>> {
    const sql = text.replace(/\s+/g, ' ').trim();
    if (sql.startsWith('SELECT state')) {
      return {
        rows: [
          {
            state: this.investigationState,
            provider_mode: this.pinnedProviderMode ?? undefined,
            model_id: this.pinnedModelId,
          } as unknown as T,
        ],
        rowCount: 1,
      };
    }
    if (sql.startsWith("UPDATE platform.investigations SET state = 'RUNNING'")) {
      this.investigationState = 'RUNNING';
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("UPDATE platform.investigations SET state = 'CANCELLED'")) {
      this.investigationState = 'CANCELLED';
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("UPDATE platform.investigations SET state = 'FAILED'")) {
      this.investigationState = 'FAILED';
      this.errorMessage = String(params[1] ?? '');
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith('UPDATE platform.investigations SET state = $2')) {
      this.investigationState = String(params[1]);
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith('UPDATE platform.investigations SET token_usage = ')) {
      if (params[1] !== null && params[1] !== undefined) {
        this.tokenUsage = JSON.parse(String(params[1])) as Record<string, unknown>;
      }
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith('UPDATE platform.incidents SET state = $2')) {
      this.incidentState = String(params[1]);
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("UPDATE platform.incidents SET state = 'INVESTIGATION_FAILED'")) {
      this.incidentState = 'INVESTIGATION_FAILED';
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith('INSERT INTO platform.audit_events')) {
      this.auditActions.push(String(params[1]));
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }

  async withTransaction<T>(fn: (client: DetectionDbClient) => Promise<T>): Promise<T> {
    return fn(this);
  }
}

describe('InvestigationHandler retry, timeout, cancellation, and token metadata', () => {
  const originalUrl = process.env.AI_ENGINE_URL;
  const originalSecret = process.env.INTERNAL_SERVICE_JWT_SECRET;
  const originalDeadline = process.env.INVESTIGATION_DEADLINE_MS;
  const originalProvider = process.env.AI_PROVIDER;

  afterEach(() => {
    process.env.AI_ENGINE_URL = originalUrl;
    process.env.INTERNAL_SERVICE_JWT_SECRET = originalSecret;
    process.env.INVESTIGATION_DEADLINE_MS = originalDeadline;
    process.env.AI_PROVIDER = originalProvider;
  });

  function makeJob() {
    return {
      investigation_id: randomUUID(),
      incident_id: randomUUID(),
      project_id: randomUUID(),
      correlation_id: randomUUID(),
      attempt: 1,
      input_window: {
        start: '2026-06-01T11:45:00.000Z',
        end: '2026-06-01T12:00:00.000Z',
      },
      pinned_revisions: [],
    };
  }

  it('retries transient 503 responses and records token usage and partial state', async () => {
    let attempts = 0;
    const server = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/internal/v1/investigations/execute') {
        attempts += 1;
        let body = '';
        req.on('data', (c) => {
          body += c;
        });
        req.on('end', () => {
          if (attempts === 1) {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'temporary overload' }));
            return;
          }
          const parsed = JSON.parse(body) as { incident_id: string; run_id: string };
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'x-token-usage': JSON.stringify({ input_tokens: 320, output_tokens: 110 }),
          });
          res.end(
            JSON.stringify({
              schema_version: 1,
              incident_id: parsed.incident_id,
              run_id: parsed.run_id,
              status: 'partial',
              observations: [{ statement: 'Observed partial logs [E1]', evidence_ids: ['E1'] }],
              hypotheses: [],
              recommended_actions: [{ action: 'Review partial evidence', requires_review: true }],
              limitations: ['Partial evidence'],
              model: { id: 'fixture-v1', prompt_version: 'v1', provider_mode: 'fixture', langfuse_trace_id: null },
              evidence_registry: [
                {
                  local_id: 'E1',
                  kind: 'log_event',
                  source_ref: 'evt_1',
                  source_revision: null,
                  excerpt: 'Partial log excerpt',
                  content_hash: 'sha256:1234567890',
                },
              ],
            }),
          );
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;

    try {
      process.env.AI_ENGINE_URL = `http://127.0.0.1:${port}`;
      process.env.INTERNAL_SERVICE_JWT_SECRET = 'test-internal-jwt-secret-32-chars-min';
      const db = new MockWorkerDb();
      const handler = new InvestigationHandler(new DetectionRepository(db));
      const result = await handler.execute(makeJob());

      expect(attempts).toBe(2);
      expect(result.investigationState).toBe('PARTIAL');
      expect(result.incidentState).toBe('REVIEW_REQUIRED');
      expect(db.tokenUsage).toEqual({ input_tokens: 320, output_tokens: 110 });
      expect(db.auditActions).toContain('investigation.completed');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('respects cooperative cancellation without calling AI Engine', async () => {
    let called = false;
    const server = http.createServer((_req, res) => {
      called = true;
      res.writeHead(500);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;

    try {
      process.env.AI_ENGINE_URL = `http://127.0.0.1:${port}`;
      process.env.INTERNAL_SERVICE_JWT_SECRET = 'test-internal-jwt-secret-32-chars-min';
      const db = new MockWorkerDb();
      db.investigationState = 'CANCELLED';

      const handler = new InvestigationHandler(new DetectionRepository(db));
      const result = await handler.execute(makeJob());

      expect(called).toBe(false);
      expect(result.investigationState).toBe('CANCELLED');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('marks FAILED and INVESTIGATION_FAILED when AI Engine times out', async () => {
    const server = http.createServer((_req, _res) => {
      // Intentionally hang past deadline
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;

    try {
      process.env.AI_ENGINE_URL = `http://127.0.0.1:${port}`;
      process.env.INTERNAL_SERVICE_JWT_SECRET = 'test-internal-jwt-secret-32-chars-min';
      process.env.INVESTIGATION_DEADLINE_MS = '1000';

      const db = new MockWorkerDb();
      const handler = new InvestigationHandler(new DetectionRepository(db));
      const result = await handler.execute(makeJob());

      expect(result.investigationState).toBe('FAILED');
      expect(result.incidentState).toBe('INVESTIGATION_FAILED');
      expect(db.auditActions).toContain('investigation.failed');
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('persists X-AI-* token usage, model_id, model_calls, latency, and estimated_cost_usd', async () => {
    const server = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/internal/v1/investigations/execute') {
        let body = '';
        req.on('data', (c) => {
          body += c;
        });
        req.on('end', () => {
          const parsed = JSON.parse(body) as { incident_id: string; run_id: string };
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'x-ai-model-id': 'gpt-4o-mini',
            'x-ai-prompt-version': 'v1',
            'x-ai-provider-mode': 'openai',
            'x-ai-input-tokens': '1000',
            'x-ai-output-tokens': '200',
            'x-ai-total-tokens': '1200',
            'x-ai-token-usage-source': 'reported',
            'x-ai-model-calls': '1',
          });
          res.end(
            JSON.stringify({
              schema_version: 1,
              incident_id: parsed.incident_id,
              run_id: parsed.run_id,
              status: 'review_required',
              observations: [{ statement: 'Observed 503 [E1]', evidence_ids: ['E1'] }],
              hypotheses: [
                {
                  rank: 1,
                  cause_category: 'dependency_degradation',
                  affected_service: 'sim-payment',
                  summary: 'Payment 503 [E1]',
                  supporting_evidence: ['E1'],
                  contradicting_evidence: [],
                  confidence: 'high',
                  limitations: 'Test',
                  verification_steps: ['Check logs'],
                },
              ],
              recommended_actions: [{ action: 'Inspect payment', requires_review: true }],
              limitations: [],
              model: { id: 'gpt-4o-mini', prompt_version: 'v1', provider_mode: 'openai', langfuse_trace_id: null },
              evidence_registry: [
                {
                  local_id: 'E1',
                  kind: 'log_event',
                  source_ref: 'evt_1',
                  source_revision: null,
                  excerpt: '503 error',
                  content_hash: 'sha256:1234567890',
                },
              ],
            }),
          );
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;

    try {
      process.env.AI_ENGINE_URL = `http://127.0.0.1:${port}`;
      process.env.INTERNAL_SERVICE_JWT_SECRET = 'test-internal-jwt-secret-32-chars-min';
      process.env.AI_PROVIDER = 'openai';
      const db = new MockWorkerDb();
      const handler = new InvestigationHandler(new DetectionRepository(db));
      const result = await handler.execute(makeJob());

      expect(result.investigationState).toBe('SUCCEEDED');
      expect(db.tokenUsage).toMatchObject({
        input_tokens: 1000,
        output_tokens: 200,
        total_tokens: 1200,
        source: 'reported',
        model_id: 'gpt-4o-mini',
        model_calls: 1,
        embedding_usage: null,
        estimated_cost_usd: 0.00027,
      });
      expect(typeof db.tokenUsage?.latency_ms).toBe('number');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('fails explicitly when worker restarts with a different AI_PROVIDER than pinned investigation', async () => {
    let called = false;
    const server = http.createServer((_req, res) => {
      called = true;
      res.writeHead(200);
      res.end('{}');
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;

    try {
      process.env.AI_ENGINE_URL = `http://127.0.0.1:${port}`;
      process.env.INTERNAL_SERVICE_JWT_SECRET = 'test-internal-jwt-secret-32-chars-min';
      process.env.AI_PROVIDER = 'fixture';

      const db = new MockWorkerDb();
      db.pinnedProviderMode = 'openai';
      db.pinnedModelId = 'gpt-4o-mini';

      const handler = new InvestigationHandler(new DetectionRepository(db));
      const result = await handler.execute({
        ...makeJob(),
        provider_mode: 'openai',
        model_id: 'gpt-4o-mini',
      });

      expect(called).toBe(false);
      expect(result.investigationState).toBe('FAILED');
      expect(result.incidentState).toBe('INVESTIGATION_FAILED');
      expect(db.errorMessage).toContain('Provider configuration mismatch');
      expect(db.auditActions).toContain('investigation.failed');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('fails explicitly when AI Engine returns a different provider_mode than pinned', async () => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => {
        body += c;
      });
      req.on('end', () => {
        const parsed = JSON.parse(body) as { incident_id: string; run_id: string };
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'x-ai-provider-mode': 'fixture',
          'x-ai-model-id': 'fixture-v1',
        });
        res.end(
          JSON.stringify({
            schema_version: 1,
            incident_id: parsed.incident_id,
            run_id: parsed.run_id,
            status: 'review_required',
            observations: [{ statement: 'Observed [E1]', evidence_ids: ['E1'] }],
            hypotheses: [],
            recommended_actions: [{ action: 'Review', requires_review: true }],
            limitations: [],
            model: { id: 'fixture-v1', prompt_version: 'v1', provider_mode: 'fixture', langfuse_trace_id: null },
            evidence_registry: [
              {
                local_id: 'E1',
                kind: 'log_event',
                source_ref: 'evt_1',
                source_revision: null,
                excerpt: '503',
                content_hash: 'sha256:1234567890',
              },
            ],
          }),
        );
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;

    try {
      process.env.AI_ENGINE_URL = `http://127.0.0.1:${port}`;
      process.env.INTERNAL_SERVICE_JWT_SECRET = 'test-internal-jwt-secret-32-chars-min';
      process.env.AI_PROVIDER = 'openai';

      const db = new MockWorkerDb();
      db.pinnedProviderMode = 'openai';

      const handler = new InvestigationHandler(new DetectionRepository(db));
      const result = await handler.execute({ ...makeJob(), provider_mode: 'openai' });

      expect(result.investigationState).toBe('FAILED');
      expect(result.incidentState).toBe('INVESTIGATION_FAILED');
      expect(db.errorMessage).toContain('Provider execution mismatch');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
