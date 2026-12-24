export const HARD_MAX_RPS = 30;
export const MIN_RPS = 1;
export const MIN_DURATION_SECONDS = 10;
export const MAX_DURATION_SECONDS = 1800;
export const MAX_WARMUP_SECONDS = 300;

export const DEFAULT_MIX = {
  browse: 0.55,
  auth: 0.15,
  checkout: 0.25,
  order_lookup: 0.05
};

function parseFiniteNumber(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(val, min, max) {
  return Math.min(Math.max(val, min), max);
}

export function parseTrafficConfig(env = {}) {
  const gatewayUrl = String(env.SIM_GATEWAY_URL || 'http://127.0.0.1:4100').replace(/\/+$/, '');
  const seed = Math.trunc(parseFiniteNumber(env.SEED ?? env.SIMULATOR_SEED, 42));
  const rawRps = parseFiniteNumber(env.TARGET_RPS, 10);
  const targetRps = clamp(rawRps, MIN_RPS, HARD_MAX_RPS);
  const durationSeconds = Math.trunc(
    clamp(parseFiniteNumber(env.DURATION_SECONDS, 60), MIN_DURATION_SECONDS, MAX_DURATION_SECONDS)
  );
  const warmupSeconds = Math.trunc(
    clamp(parseFiniteNumber(env.WARMUP_SECONDS, 5), 0, MAX_WARMUP_SECONDS)
  );

  const rawMix = {
    browse: Math.max(0, parseFiniteNumber(env.MIX_BROWSE, DEFAULT_MIX.browse)),
    auth: Math.max(0, parseFiniteNumber(env.MIX_AUTH, DEFAULT_MIX.auth)),
    checkout: Math.max(0, parseFiniteNumber(env.MIX_CHECKOUT, DEFAULT_MIX.checkout)),
    order_lookup: Math.max(0, parseFiniteNumber(env.MIX_ORDER_LOOKUP, DEFAULT_MIX.order_lookup))
  };

  const sum = rawMix.browse + rawMix.auth + rawMix.checkout + rawMix.order_lookup;
  const mix =
    sum > 0
      ? {
          browse: rawMix.browse / sum,
          auth: rawMix.auth / sum,
          checkout: rawMix.checkout / sum,
          order_lookup: rawMix.order_lookup / sum
        }
      : { ...DEFAULT_MIX };

  const summaryPath = String(env.SUMMARY_PATH || '/tmp/k6-summary.json');

  return {
    gatewayUrl,
    seed,
    targetRps,
    rpsCapped: rawRps > HARD_MAX_RPS,
    durationSeconds,
    warmupSeconds,
    mix,
    summaryPath
  };
}

export function createPrng(seed) {
  let state = seed >>> 0;
  return function next() {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function pickOperation(randValue, mix = DEFAULT_MIX) {
  const c1 = mix.browse;
  const c2 = c1 + mix.auth;
  const c3 = c2 + mix.checkout;
  if (randValue < c1) return 'browse';
  if (randValue < c2) return 'auth';
  if (randValue < c3) return 'checkout';
  return 'order_lookup';
}

export const TRACKED_STATUS_CODES = [200, 201, 400, 401, 404, 429, 500, 502, 503, 504];

export function buildSummary(data, config) {
  const metrics = (data && data.metrics) || {};
  const completedCount = metrics.http_reqs?.values?.count ?? 0;
  const p95LatencyMs = metrics.http_req_duration?.values?.['p(95)'] ?? 0;

  const statusHistogram = {};
  for (const code of TRACKED_STATUS_CODES) {
    const count = metrics[`status_${code}`]?.values?.count ?? 0;
    if (count > 0) {
      statusHistogram[String(code)] = count;
    }
  }
  const otherCount = metrics.status_other?.values?.count ?? 0;
  if (otherCount > 0) {
    statusHistogram.other = otherCount;
  }

  return {
    seed: config.seed,
    target_rps: config.targetRps,
    duration_seconds: config.durationSeconds,
    warmup_seconds: config.warmupSeconds,
    completed_count: completedCount,
    status_histogram: statusHistogram,
    p95_latency_ms: Number(p95LatencyMs.toFixed(3))
  };
}
