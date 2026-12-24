import { createHash } from 'node:crypto';

export const DEFAULT_EMBEDDING_DIM = 64;
export const FIXTURE_EMBEDDING_MODEL = 'fixture-hash-v1';

export function resolveEmbeddingDim(dim?: number): number {
  if (dim !== undefined) {
    if (!Number.isInteger(dim) || dim <= 0) {
      throw new Error(`Invalid embedding dimension: ${dim}`);
    }
    return dim;
  }
  const raw = process.env.AI_EMBEDDING_DIM;
  if (!raw) return DEFAULT_EMBEDDING_DIM;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid AI_EMBEDDING_DIM: ${raw}`);
  }
  return parsed;
}

function tokenize(text: string): string[] {
  const normalized = text.toLowerCase();
  const words = normalized.match(/[a-z0-9_]+/g) ?? [];
  const features: string[] = [...words];
  for (const word of words) {
    if (word.length >= 3) {
      for (let i = 0; i <= word.length - 3; i++) {
        features.push(`tg:${word.slice(i, i + 3)}`);
      }
    }
  }
  return features;
}

/**
 * Deterministic, zero-cost fixture embedding generator (no external API calls).
 * Produces an L2-normalized vector of length `dim` (default AI_EMBEDDING_DIM=64).
 */
export function computeFixtureEmbedding(
  text: string,
  dim?: number,
): number[] {
  const size = resolveEmbeddingDim(dim);
  const vec = new Array<number>(size).fill(0);
  const features = tokenize(text);

  if (features.length === 0) {
    vec[0] = 1;
    return vec;
  }

  for (const feature of features) {
    const digest = createHash('sha256').update(feature).digest();
    const bucket = digest.readUInt32BE(0) % size;
    const sign = (digest[4]! & 1) === 0 ? 1 : -1;
    const weight = feature.startsWith('tg:') ? 0.5 : 1.0;
    vec[bucket] = (vec[bucket] ?? 0) + sign * weight;
  }

  let normSq = 0;
  for (const val of vec) {
    normSq += val * val;
  }
  if (normSq === 0) {
    vec[0] = 1;
    return vec;
  }
  const norm = Math.sqrt(normSq);
  return vec.map((val) => Number((val / norm).toFixed(8)));
}

export function cosineSimilarity(
  a: readonly number[],
  b: readonly number[],
): number {
  if (a.length !== b.length || a.length === 0) {
    throw new Error('Vectors must have the same non-zero length');
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i]!;
    const vb = b[i]!;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}
