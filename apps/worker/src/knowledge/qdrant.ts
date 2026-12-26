import { cosineSimilarity } from './embeddings';

export interface QdrantChunkPayload {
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

export interface QdrantPoint {
  id: string;
  vector: number[];
  payload: QdrantChunkPayload;
}

export interface QdrantClient {
  ensureCollection(collectionName: string, vectorDim: number): Promise<void>;
  upsertPoints(collectionName: string, points: QdrantPoint[]): Promise<void>;
}

const UPSERT_BATCH = 128;

export class HttpQdrantClient implements QdrantClient {
  private readonly baseUrl: string;

  constructor(baseUrl?: string) {
    this.baseUrl = (
      baseUrl ??
      process.env.QDRANT_URL ??
      'http://127.0.0.1:6333'
    ).replace(/\/+$/, '');
  }

  async ensureCollection(
    collectionName: string,
    vectorDim: number,
  ): Promise<void> {
    const getRes = await fetch(
      `${this.baseUrl}/collections/${encodeURIComponent(collectionName)}`,
    );
    if (getRes.ok) {
      return;
    }
    if (getRes.status !== 404) {
      throw new Error(
        `Qdrant collection check failed with status ${getRes.status}`,
      );
    }

    const createRes = await fetch(
      `${this.baseUrl}/collections/${encodeURIComponent(collectionName)}`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          vectors: {
            size: vectorDim,
            distance: 'Cosine',
          },
        }),
      },
    );
    if (!createRes.ok) {
      const body = await createRes.text();
      throw new Error(
        `Qdrant collection creation failed (${createRes.status}): ${body}`,
      );
    }
  }

  async upsertPoints(
    collectionName: string,
    points: QdrantPoint[],
  ): Promise<void> {
    for (let i = 0; i < points.length; i += UPSERT_BATCH) {
      await this.upsertBatch(collectionName, points.slice(i, i + UPSERT_BATCH));
    }
  }

  private async upsertBatch(collectionName: string, points: QdrantPoint[]): Promise<void> {
    const res = await fetch(
      `${this.baseUrl}/collections/${encodeURIComponent(collectionName)}/points?wait=true`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ points }),
      },
    );
    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Qdrant upsert failed (${res.status}): ${body}`);
    }
  }
}

export class InMemoryQdrantClient implements QdrantClient {
  readonly collections = new Map<
    string,
    { vectorDim: number; points: Map<string, QdrantPoint> }
  >();

  async ensureCollection(
    collectionName: string,
    vectorDim: number,
  ): Promise<void> {
    if (!this.collections.has(collectionName)) {
      this.collections.set(collectionName, {
        vectorDim,
        points: new Map(),
      });
    }
  }

  async upsertPoints(
    collectionName: string,
    points: QdrantPoint[],
  ): Promise<void> {
    const col = this.collections.get(collectionName);
    if (!col) {
      throw new Error(`Collection ${collectionName} does not exist`);
    }
    for (const point of points) {
      if (point.vector.length !== col.vectorDim) {
        throw new Error(
          `Vector dim mismatch: expected ${col.vectorDim}, got ${point.vector.length}`,
        );
      }
      col.points.set(point.id, point);
    }
  }

  search(
    collectionName: string,
    queryVector: readonly number[],
    filter: { project_id: string; revision_ids: string[] },
    limit = 10,
  ): Array<{ id: string; score: number; payload: QdrantChunkPayload }> {
    const col = this.collections.get(collectionName);
    if (!col || filter.revision_ids.length === 0) return [];
    const allowedRevs = new Set(filter.revision_ids);

    const scored: Array<{
      id: string;
      score: number;
      payload: QdrantChunkPayload;
    }> = [];
    for (const point of col.points.values()) {
      if (point.payload.project_id !== filter.project_id) continue;
      if (!allowedRevs.has(point.payload.revision_id)) continue;
      scored.push({
        id: point.id,
        score: cosineSimilarity(queryVector, point.vector),
        payload: point.payload,
      });
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit);
  }
}
