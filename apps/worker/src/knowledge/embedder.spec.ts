import { collectionName, createEmbedder } from './embedder';
import { serviceForPath } from './service-slug';

const KEY = 'test-key-not-real';

function fakeFetch(sent: Array<{ model: string; input: string[] }>, dim = 1536): typeof fetch {
  return (async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { model: string; input: string[] };
    sent.push(body);
    // Out of order, as the index field allows.
    const data = body.input.map((_, index) => ({ index, embedding: new Array(dim).fill(index) })).reverse();
    return new Response(JSON.stringify({ data, usage: { total_tokens: body.input.length * 10 } }));
  }) as unknown as typeof fetch;
}

describe('embedder', () => {
  it('names the collections exactly as retrieval reads them', () => {
    expect(createEmbedder({ AI_PROVIDER: 'fixture' }).collection).toBe('knowledge_chunks__fixture_fixture_hash_dim64');
    expect(createEmbedder({ AI_PROVIDER: 'openai', AI_EMBEDDING_DIM: '64' }).collection).toBe(
      'knowledge_chunks__openai_text_embedding_3_small_dim1536',
    );
    expect(collectionName(' ', 'openai', 'a.b', 3)).toBe('knowledge_chunks__openai_a_b_dim3');
  });

  it('batches requests, keeps the order and counts tokens', async () => {
    const sent: Array<{ model: string; input: string[] }> = [];
    const embedder = createEmbedder({ AI_PROVIDER: 'openai', OPENAI_API_KEY: KEY }, fakeFetch(sent));
    const { vectors, tokens } = await embedder.embed(Array.from({ length: 70 }, (_, i) => `text ${i}`));
    expect(sent.map((b) => b.input.length)).toEqual([64, 6]);
    expect(vectors[1]![0]).toBe(1);
    expect(vectors[65]![0]).toBe(1);
    expect(tokens).toBe(700);
  });

  it('redacts credentials before anything leaves the process', async () => {
    const sent: Array<{ model: string; input: string[] }> = [];
    const embedder = createEmbedder({ AI_PROVIDER: 'openai', OPENAI_API_KEY: KEY }, fakeFetch(sent));
    await embedder.embed(['password=hunter2222 postgres://app:s3cretpw@db/x ops@example.com pool limit is 20']);
    const text = sent[0]!.input[0]!;
    for (const secret of ['hunter2222', 's3cretpw', 'ops@example.com']) expect(text).not.toContain(secret);
    expect(text).toContain('pool limit is 20');
  });

  it('refuses to index without a key, with too much text, or with an unexpected answer', async () => {
    await expect(createEmbedder({ AI_PROVIDER: 'openai' }).embed(['a'])).rejects.toThrow('OPENAI_API_KEY');
    const env = { AI_PROVIDER: 'openai', OPENAI_API_KEY: KEY };
    const sent: Array<{ model: string; input: string[] }> = [];
    await expect(createEmbedder(env, fakeFetch(sent)).embed(new Array(200).fill('x'.repeat(16_000)))).rejects.toThrow('too large');
    expect(sent).toHaveLength(0);
    await expect(createEmbedder(env, fakeFetch(sent, 8)).embed(['a'])).rejects.toThrow('does not match');
  });
});

describe('serviceForPath', () => {
  const slugs = ['sim-payment', 'sim-order', 'sim-auth'];
  it('uses the names the project gave its services', () => {
    expect(serviceForPath('simulation/payment/src/app.ts', slugs)).toBe('sim-payment');
    expect(serviceForPath('docs/sim-order.md', slugs)).toBe('sim-order');
    expect(serviceForPath('fixtures/auth-runbook.md', slugs)).toBe('sim-auth');
  });
  it('leaves shared or ambiguous files unassigned', () => {
    expect(serviceForPath('simulation/shared/src/db.ts', slugs)).toBeNull();
    expect(serviceForPath('docs/order-and-payment.md', slugs)).toBeNull();
    expect(serviceForPath('docs/author.md', slugs)).toBeNull();
  });
});
