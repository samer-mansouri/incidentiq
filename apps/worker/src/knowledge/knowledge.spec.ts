import Ajv2020 from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { chunkCode, chunkMarkdown } from './chunker';
import { computeFixtureEmbedding, cosineSimilarity } from './embeddings';
import { KnowledgeIndexer, type DbClientLike, type DbExecutorLike } from './indexer';
import { InMemoryQdrantClient } from './qdrant';

interface MemSource {
  id: string;
  project_id: string;
  status: string;
  active_revision_id: string | null;
}

interface MemRevision {
  id: string;
  project_id: string;
  source_id: string;
  revision: string;
  content_hash: string;
  embedding_model: string | null;
  embedding_dim: number | null;
  chunk_count: number;
  status: string;
  error_message: string | null;
  indexed_at: string | null;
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

class InMemoryWorkerDb implements DbExecutorLike {
  readonly sources = new Map<string, MemSource>();
  readonly revisions = new Map<string, MemRevision>();
  readonly chunks = new Map<string, MemChunk>();

  async query<T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = [],
  ): Promise<{ rows: T[] }> {
    const normalized = sql.replace(/\s+/g, ' ').trim();

    if (normalized.startsWith('INSERT INTO platform.source_revisions')) {
      const [id, projectId, sourceId, revision, contentHash, model, dim] =
        params as [string, string, string, string, string, string, number];
      for (const existing of this.revisions.values()) {
        if (
          existing.source_id === sourceId &&
          existing.revision === revision &&
          existing.content_hash === contentHash
        ) {
          existing.status = 'staging';
          existing.error_message = null;
          return { rows: [{ id: existing.id } as unknown as T] };
        }
      }
      this.revisions.set(id, {
        id,
        project_id: projectId,
        source_id: sourceId,
        revision,
        content_hash: contentHash,
        embedding_model: model,
        embedding_dim: dim,
        chunk_count: 0,
        status: 'staging',
        error_message: null,
        indexed_at: null,
      });
      return { rows: [{ id } as unknown as T] };
    }

    if (normalized.startsWith('SELECT id, path, line_start, text_hash FROM platform.chunks')) {
      const [projectId, revisionId] = params as [string, string];
      return {
        rows: [...this.chunks.values()].filter((c) => c.project_id === projectId && c.revision_id === revisionId) as unknown as T[],
      };
    }

    if (normalized.startsWith('INSERT INTO platform.chunks')) {
      const [
        id,
        projectId,
        sourceId,
        revisionId,
        serviceSlug,
        sourceType,
        chunkPath,
        lineStart,
        lineEnd,
        symbol,
        heading,
        textHash,
        text,
      ] = params as [
        string,
        string,
        string,
        string,
        string | null,
        string,
        string,
        number | null,
        number | null,
        string | null,
        string | null,
        string,
        string,
      ];
      this.chunks.set(id, {
        id,
        project_id: projectId,
        source_id: sourceId,
        revision_id: revisionId,
        service_slug: serviceSlug,
        source_type: sourceType,
        path: chunkPath,
        line_start: lineStart,
        line_end: lineEnd,
        symbol,
        heading,
        text_hash: textHash,
        text,
      });
      return { rows: [] };
    }

    if (
      normalized.startsWith(
        "UPDATE platform.source_revisions SET status = 'superseded'",
      )
    ) {
      const [sourceId, projectId, excludeId] = params as [
        string,
        string,
        string,
      ];
      for (const rev of this.revisions.values()) {
        if (
          rev.source_id === sourceId &&
          rev.project_id === projectId &&
          rev.status === 'active' &&
          rev.id !== excludeId
        ) {
          rev.status = 'superseded';
        }
      }
      return { rows: [] };
    }

    if (
      normalized.startsWith(
        "UPDATE platform.source_revisions SET status = 'active'",
      )
    ) {
      const [chunkCount, model, dim, revId, projectId] = params as [
        number,
        string,
        number,
        string,
        string,
      ];
      const rev = this.revisions.get(revId);
      if (rev && rev.project_id === projectId) {
        rev.status = 'active';
        rev.chunk_count = chunkCount;
        rev.embedding_model = model;
        rev.embedding_dim = dim;
        rev.indexed_at = new Date().toISOString();
      }
      return { rows: [] };
    }

    if (
      normalized.startsWith(
        "UPDATE platform.source_revisions SET status = 'failed'",
      )
    ) {
      const [errMsg, revId, projectId] = params as [string, string, string];
      const rev = this.revisions.get(revId);
      if (rev && rev.project_id === projectId) {
        rev.status = 'failed';
        rev.error_message = errMsg;
      }
      return { rows: [] };
    }

    if (
      normalized.startsWith(
        'UPDATE platform.knowledge_sources SET active_revision_id =',
      )
    ) {
      const [revId, sourceId, projectId] = params as [string, string, string];
      const src = this.sources.get(sourceId);
      if (src && src.project_id === projectId) {
        src.active_revision_id = revId;
        src.status = 'active';
      }
      return { rows: [] };
    }

    throw new Error(`Unhandled SQL: ${normalized}`);
  }

  async withTransaction<T>(fn: (client: DbClientLike) => Promise<T>): Promise<T> {
    return fn(this);
  }
}

describe('Knowledge Worker Ingestion', () => {
  const schemasDir = path.resolve(
    __dirname,
    '../../../../packages/contracts/schemas',
  );
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  const validateChunk = ajv.compile(
    JSON.parse(
      fs.readFileSync(path.join(schemasDir, 'chunk.schema.json'), 'utf8'),
    ),
  );

  it('chunks Markdown and code with provenance matching chunk.schema.json', () => {
    const paymentMd = fs.readFileSync(
      path.resolve(
        __dirname,
        '../../../../simulation/fixtures/knowledge/payment-runbook.md',
      ),
      'utf8',
    );
    const mdChunks = chunkMarkdown({
      projectId: randomUUID(),
      sourceId: randomUUID(),
      revisionId: randomUUID(),
      sourceType: 'runbook',
      path: 'simulation/fixtures/knowledge/payment-runbook.md',
      content: paymentMd,
      serviceSlug: 'payment',
    });

    expect(mdChunks.length).toBeGreaterThanOrEqual(3);
    for (const c of mdChunks) {
      expect(validateChunk(c)).toBe(true);
      expect(c.line_start).toBeGreaterThanOrEqual(1);
      expect(c.line_end).toBeGreaterThanOrEqual(c.line_start!);
      expect(c.heading).toBeTruthy();
      expect(c.text_hash.length).toBeGreaterThanOrEqual(8);
    }

    const sampleTs = [
      'export function authorizePayment(amountCents: number): boolean {',
      '  return amountCents > 0;',
      '}',
      '',
      'export class PaymentClient {',
      '  ping(): string { return "ok"; }',
      '}',
    ].join('\n');

    const codeChunks = chunkCode({
      projectId: randomUUID(),
      sourceId: randomUUID(),
      revisionId: randomUUID(),
      sourceType: 'code',
      path: 'simulation/payment/src/app.ts',
      content: sampleTs,
      serviceSlug: 'payment',
    });

    expect(codeChunks.map((c) => c.symbol)).toEqual([
      'authorizePayment',
      'PaymentClient',
    ]);
    for (const c of codeChunks) {
      expect(validateChunk(c)).toBe(true);
    }
  });

  it('generates deterministic 64-dim fixture embeddings', () => {
    const v1 = computeFixtureEmbedding('payment 503 timeout');
    const v2 = computeFixtureEmbedding('payment 503 timeout');
    const vOther = computeFixtureEmbedding('database migration schema users');

    expect(v1).toHaveLength(64);
    expect(cosineSimilarity(v1, v2)).toBeCloseTo(1.0, 5);
    expect(
      cosineSimilarity(v1, computeFixtureEmbedding('payment 503 error')),
    ).toBeGreaterThan(cosineSimilarity(v1, vOther));
  });

  it('switches revisions atomically without mixing revisions and isolates tenants in Qdrant', async () => {
    const db = new InMemoryWorkerDb();
    const qdrant = new InMemoryQdrantClient();
    const indexer = new KnowledgeIndexer(db, qdrant);

    const projA = randomUUID();
    const srcA = randomUUID();
    db.sources.set(srcA, {
      id: srcA,
      project_id: projA,
      status: 'pending',
      active_revision_id: null,
    });

    const projB = randomUUID();
    const srcB = randomUUID();
    db.sources.set(srcB, {
      id: srcB,
      project_id: projB,
      status: 'pending',
      active_revision_id: null,
    });

    const rev1 = await indexer.indexSource({
      projectId: projA,
      sourceId: srcA,
      sourceType: 'runbook',
      revision: 'v1',
      files: [
        {
          path: 'runbooks/payment.md',
          service_slug: 'payment',
          content: '# Payment\nLegacy 502 gateway fallback guidance.',
        },
      ],
    });

    const rev2 = await indexer.indexSource({
      projectId: projA,
      sourceId: srcA,
      sourceType: 'runbook',
      revision: 'v2',
      files: [
        {
          path: 'runbooks/payment.md',
          service_slug: 'payment',
          content: '# Payment\nUpdated 503 payment processor timeout triage.',
        },
      ],
    });

    expect(db.revisions.get(rev1.revisionId)?.status).toBe('superseded');
    expect(db.revisions.get(rev2.revisionId)?.status).toBe('active');
    expect(db.sources.get(srcA)?.active_revision_id).toBe(rev2.revisionId);

    const revB = await indexer.indexSource({
      projectId: projB,
      sourceId: srcB,
      sourceType: 'runbook',
      revision: 'v1',
      files: [
        {
          path: 'runbooks/payment.md',
          service_slug: 'payment',
          content: '# Payment\nTenant B secret payment processor notes.',
        },
      ],
    });

    const hitsA = qdrant.search(
      'knowledge_chunks__fixture_fixture_hash_dim64',
      computeFixtureEmbedding('payment timeout'),
      { project_id: projA, revision_ids: [rev2.revisionId] },
    );
    expect(hitsA).toHaveLength(1);
    expect(hitsA[0]!.payload.project_id).toBe(projA);
    expect(hitsA[0]!.payload.revision_id).toBe(rev2.revisionId);

    const hitsB = qdrant.search(
      'knowledge_chunks__fixture_fixture_hash_dim64',
      computeFixtureEmbedding('payment processor'),
      { project_id: projB, revision_ids: [revB.revisionId] },
    );
    expect(hitsB).toHaveLength(1);
    expect(hitsB[0]!.payload.project_id).toBe(projB);
  });
});
