import { computeFixtureEmbedding, resolveEmbeddingDim } from './embeddings';

export interface Embedder {
  readonly model: string;
  readonly dim: number;
  /** The vector collection retrieval reads for this provider, model and dimension. */
  readonly collection: string;
  embed(texts: string[]): Promise<{ vectors: number[][]; tokens: number }>;
}

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED]'],
  [/\bBearer\s+[\w.\-+/=]{8,}/gi, 'Bearer [REDACTED]'],
  [/\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{5,}\b/g, '[REDACTED]'],
  [/\b(?:sk-[\w-]{12,}|gh[pousr]_\w{12,}|AKIA[0-9A-Z]{16}|iq[ks]_\w{12,})/g, '[REDACTED]'],
  [/\b(postgresql|postgres|mysql|redis|amqp):\/\/[^:\s]*:[^@\s]+@/gi, '$1://[REDACTED]@'],
  [/\b(password|passwd|secret|api_key|apikey|access_token|refresh_token|auth_token)\s*[:=]\s*['"]?[^\s'",;]{4,}['"]?/gi, '$1=[REDACTED]'],
  [/\b[\w.%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED]'],
];

export function redactForEmbedding(text: string): string {
  return SECRET_PATTERNS.reduce((out, [pattern, replacement]) => out.replace(pattern, replacement), text);
}

/** Same naming as resolve_collection_name in the AI engine. */
export function collectionName(base: string, mode: string, model: string, dim: number): string {
  const clean = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return `${base.trim() || 'knowledge_chunks'}__${clean(mode)}_${clean(model)}_dim${dim}`;
}

const OPENAI_DIM = 1536;
const BATCH_TEXTS = 64;
const MAX_TEXT_CHARS = 16_000;
/** Roughly 500,000 tokens, or one US cent with text-embedding-3-small. */
export const MAX_SOURCE_CHARS = 2_000_000;

export function createEmbedder(env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch): Embedder {
  const base = env.QDRANT_COLLECTION_BASE ?? 'knowledge_chunks';
  if (env.AI_PROVIDER !== 'openai') {
    const dim = resolveEmbeddingDim(env.AI_EMBEDDING_DIM ? Number(env.AI_EMBEDDING_DIM) : undefined);
    return {
      model: 'fixture-hash-v1',
      dim,
      collection: env.QDRANT_COLLECTION_NAME ?? collectionName(base, 'fixture', 'fixture-hash', dim),
      embed: async (texts) => ({ vectors: texts.map((t) => computeFixtureEmbedding(t, dim)), tokens: 0 }),
    };
  }

  const model = env.OPENAI_EMBEDDING_MODEL?.trim() || 'text-embedding-3-small';
  return {
    model,
    dim: OPENAI_DIM,
    collection: env.QDRANT_COLLECTION_NAME ?? collectionName(base, 'openai', model, OPENAI_DIM),
    async embed(texts) {
      if (!env.OPENAI_API_KEY) throw new Error('OPENAI_API_KEY is required to index knowledge with AI_PROVIDER=openai');
      const inputs = texts.map((t) => redactForEmbedding(t).slice(0, MAX_TEXT_CHARS) || ' ');
      const size = inputs.reduce((n, t) => n + t.length, 0);
      if (size > MAX_SOURCE_CHARS) throw new Error(`Knowledge source is too large to embed (${size} characters)`);
      const vectors: number[][] = [];
      let tokens = 0;
      for (let i = 0; i < inputs.length; i += BATCH_TEXTS) {
        const batch = inputs.slice(i, i + BATCH_TEXTS);
        const res = await fetchImpl('https://api.openai.com/v1/embeddings', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${env.OPENAI_API_KEY}` },
          body: JSON.stringify({ model, input: batch }),
          signal: AbortSignal.timeout(30_000),
        });
        // The response body can echo request details, so only its code is reported.
        if (!res.ok) throw new Error(`Embedding request failed with HTTP ${res.status}`);
        const body = (await res.json()) as { data: Array<{ index: number; embedding: number[] }>; usage?: { total_tokens?: number } };
        const ordered = [...body.data].sort((a, b) => a.index - b.index).map((d) => d.embedding);
        if (ordered.length !== batch.length || ordered.some((v) => v.length !== OPENAI_DIM)) {
          throw new Error('Embedding response does not match the request');
        }
        vectors.push(...ordered);
        tokens += body.usage?.total_tokens ?? 0;
      }
      return { vectors, tokens };
    },
  };
}
