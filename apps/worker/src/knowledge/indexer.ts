import { createHash, randomUUID } from 'node:crypto';
import {
  chunkDocument,
  type KnowledgeChunk,
  type KnowledgeSourceType,
} from './chunker';
import { createEmbedder, type Embedder } from './embedder';
import type { QdrantClient, QdrantPoint } from './qdrant';

export interface DbClientLike {
  query<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: T[] }>;
}

export interface DbExecutorLike extends DbClientLike {
  withTransaction<T>(fn: (client: DbClientLike) => Promise<T>): Promise<T>;
}

export interface SourceFileInput {
  path: string;
  content: string;
  service_slug?: string | null;
}

export interface IndexSourceInput {
  projectId: string;
  sourceId: string;
  sourceType: KnowledgeSourceType;
  revision: string;
  files: SourceFileInput[];
  collectionName?: string;
}

export interface IndexSourceResult {
  revisionId: string;
  contentHash: string;
  chunkCount: number;
  embeddingModel: string;
  embeddingDim: number;
  embeddingTokens: number;
  status: 'active';
}

/** The same chunk of the same revision always gets the same id, so indexing again never duplicates vectors. */
function stableChunkId(chunk: KnowledgeChunk): string {
  const h = createHash('sha256')
    .update(JSON.stringify([chunk.revision_id, chunk.path, chunk.line_start, chunk.text_hash]))
    .digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export function computeBundleContentHash(files: SourceFileInput[]): string {
  const hash = createHash('sha256');
  const sorted = [...files].sort((a, b) => a.path.localeCompare(b.path));
  for (const f of sorted) {
    hash.update(f.path, 'utf8');
    hash.update('\0', 'utf8');
    hash.update(f.content, 'utf8');
    hash.update('\0', 'utf8');
  }
  return hash.digest('hex');
}

export class KnowledgeIndexer {
  constructor(
    private readonly db: DbExecutorLike,
    private readonly qdrant: QdrantClient,
    private readonly embedder: Embedder = createEmbedder(),
  ) {}

  async indexSource(input: IndexSourceInput): Promise<IndexSourceResult> {
    const { model: embeddingModel, dim: embeddingDim } = this.embedder;
    const collectionName = input.collectionName ?? this.embedder.collection;
    const contentHash = computeBundleContentHash(input.files);
    const revisionId = randomUUID();

    // 1. Create staging revision record
    const revRes = await this.db.query<{ id: string }>(
      `INSERT INTO platform.source_revisions
         (id, project_id, source_id, revision, content_hash, embedding_model, embedding_dim, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'staging')
       ON CONFLICT (source_id, revision, content_hash) DO UPDATE
         SET status = 'staging', error_message = NULL
       RETURNING id`,
      [
        revisionId,
        input.projectId,
        input.sourceId,
        input.revision,
        contentHash,
        embeddingModel,
        embeddingDim,
      ],
    );
    const effectiveRevisionId = revRes.rows[0]?.id ?? revisionId;

    try {
      // 2. Chunk all files with full provenance
      const chunks: KnowledgeChunk[] = [];
      for (const file of input.files) {
        const fileChunks = chunkDocument({
          projectId: input.projectId,
          sourceId: input.sourceId,
          revisionId: effectiveRevisionId,
          sourceType: input.sourceType,
          path: file.path,
          content: file.content,
          serviceSlug: file.service_slug ?? null,
        });
        for (const chunk of fileChunks) chunks.push({ ...chunk, id: stableChunkId({ ...chunk, revision_id: effectiveRevisionId }) });
      }
      // A revision indexed before ids were stable keeps the ids that stored evidence already refers to.
      const known = await this.db.query<{ id: string; path: string; line_start: number | null; text_hash: string }>(
        `SELECT id, path, line_start, text_hash FROM platform.chunks WHERE project_id = $1 AND revision_id = $2`,
        [input.projectId, effectiveRevisionId],
      );
      const knownIds = new Map(known.rows.map((r) => [JSON.stringify([r.path, r.line_start, r.text_hash]), r.id]));
      for (const chunk of chunks) {
        chunk.id = knownIds.get(JSON.stringify([chunk.path, chunk.line_start, chunk.text_hash])) ?? chunk.id;
      }

      // 3. Embed with the model that retrieval queries, and upsert into Qdrant
      const { vectors, tokens: embeddingTokens } = await this.embedder.embed(chunks.map((c) => c.text));
      await this.qdrant.ensureCollection(collectionName, embeddingDim);
      const points: QdrantPoint[] = chunks.map((chunk, i) => ({
        id: chunk.id,
        vector: vectors[i]!,
        payload: {
          project_id: chunk.project_id,
          source_id: chunk.source_id,
          revision_id: chunk.revision_id,
          service_slug: chunk.service_slug,
          source_type: chunk.source_type,
          path: chunk.path,
          line_start: chunk.line_start,
          line_end: chunk.line_end,
          symbol: chunk.symbol,
          heading: chunk.heading,
          text_hash: chunk.text_hash,
          text: chunk.text,
        },
      }));
      await this.qdrant.upsertPoints(collectionName, points);

      // 4. Atomically insert chunks, supersede old active revision, and activate new revision
      await this.db.withTransaction(async (client) => {
        for (const chunk of chunks) {
          await client.query(
            `INSERT INTO platform.chunks
               (id, project_id, source_id, revision_id, service_slug, source_type,
                path, line_start, line_end, symbol, heading, text_hash, text)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
             ON CONFLICT (revision_id, path, line_start, text_hash) DO NOTHING`,
            [
              chunk.id,
              chunk.project_id,
              chunk.source_id,
              chunk.revision_id,
              chunk.service_slug,
              chunk.source_type,
              chunk.path,
              chunk.line_start,
              chunk.line_end,
              chunk.symbol,
              chunk.heading,
              chunk.text_hash,
              chunk.text,
            ],
          );
        }

        await client.query(
          `UPDATE platform.source_revisions
           SET status = 'superseded'
           WHERE source_id = $1 AND project_id = $2 AND status = 'active' AND id <> $3`,
          [input.sourceId, input.projectId, effectiveRevisionId],
        );

        await client.query(
          `UPDATE platform.source_revisions
           SET status = 'active',
               chunk_count = $1,
               embedding_model = $2,
               embedding_dim = $3,
               indexed_at = now()
           WHERE id = $4 AND project_id = $5`,
          [
            chunks.length,
            embeddingModel,
            embeddingDim,
            effectiveRevisionId,
            input.projectId,
          ],
        );

        await client.query(
          `UPDATE platform.knowledge_sources
           SET active_revision_id = $1, status = 'active'
           WHERE id = $2 AND project_id = $3`,
          [effectiveRevisionId, input.sourceId, input.projectId],
        );
      });

      return {
        revisionId: effectiveRevisionId,
        contentHash,
        chunkCount: chunks.length,
        embeddingModel,
        embeddingDim,
        embeddingTokens,
        status: 'active',
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await this.db.query(
        `UPDATE platform.source_revisions
         SET status = 'failed', error_message = $1
         WHERE id = $2 AND project_id = $3`,
        [message.slice(0, 1000), effectiveRevisionId, input.projectId],
      );
      throw err;
    }
  }
}
