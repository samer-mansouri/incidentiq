import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

function createRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ACCOUNTS = ['acct-1', 'acct-2', 'acct-3'];

export async function runWorkload(options) {
  const rps = Math.max(1, Number(options.rps ?? 5));
  const seconds = Math.max(1, Number(options.seconds ?? 60));
  const baseUrl = String(options.url ?? 'http://127.0.0.1:4300').replace(/\/+$/, '');
  const seed = Number(options.seed ?? 42);

  const rng = createRng(seed);
  const totalRequests = Math.round(rps * seconds);
  const intervalMs = 1000 / rps;
  const startedAt = Date.now();
  let ok = 0;
  let failed = 0;

  for (let i = 0; i < totalRequests; i++) {
    const account = ACCOUNTS[Math.floor(rng() * ACCOUNTS.length)];
    const isOrder = rng() < 0.35;
    const amountCents = 500 + Math.floor(rng() * 5000);

    try {
      const resp = isOrder
        ? await fetch(`${baseUrl}/storefront/orders`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ account, amount_cents: amountCents }),
            signal: AbortSignal.timeout(4000)
          })
        : await fetch(`${baseUrl}/storefront/account/${encodeURIComponent(account)}`, {
            signal: AbortSignal.timeout(4000)
          });
      if (resp.ok) {
        ok++;
      } else {
        failed++;
      }
    } catch {
      failed++;
    }

    const nextDue = startedAt + (i + 1) * intervalMs;
    const waitMs = nextDue - Date.now();
    if (waitMs > 0 && i + 1 < totalRequests) {
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }

  return {
    total: totalRequests,
    ok,
    failed,
    duration_ms: Date.now() - startedAt,
    error_rate: totalRequests > 0 ? Math.round((failed / totalRequests) * 10000) / 10000 : 0,
    seed
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { values } = parseArgs({
    options: {
      rps: { type: 'string', default: '5' },
      seconds: { type: 'string', default: '60' },
      url: { type: 'string', default: 'http://127.0.0.1:4300' },
      seed: { type: 'string', default: '42' }
    }
  });
  const summary = await runWorkload(values);
  console.log(JSON.stringify(summary));
}
