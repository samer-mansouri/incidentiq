import http from 'k6/http';
import { check } from 'k6';
import { Counter } from 'k6/metrics';
import {
  buildSummary,
  createPrng,
  parseTrafficConfig,
  pickOperation,
  TRACKED_STATUS_CODES
} from './lib.js';

const config = parseTrafficConfig(__ENV);
const fixtures = JSON.parse(open('../fixtures/db/fixtures.json'));

const statusCounters = {};
for (const code of TRACKED_STATUS_CODES) {
  statusCounters[code] = new Counter(`status_${code}`);
}
const statusOther = new Counter('status_other');

const stages = [];
if (config.warmupSeconds > 0) {
  stages.push({ target: config.targetRps, duration: `${config.warmupSeconds}s` });
}
stages.push({ target: config.targetRps, duration: `${config.durationSeconds}s` });

export const options = {
  scenarios: {
    ecommerce_traffic: {
      executor: 'ramping-arrival-rate',
      startRate: config.warmupSeconds > 0 ? 1 : config.targetRps,
      timeUnit: '1s',
      preAllocatedVUs: Math.max(10, config.targetRps * 2),
      maxVUs: Math.max(30, config.targetRps * 4),
      stages
    }
  }
};

const recentOrderRefs = [];

function recordStatus(status) {
  const counter = statusCounters[status];
  if (counter) {
    counter.add(1);
  } else {
    statusOther.add(1);
  }
}

export default function () {
  const iterSeed = (config.seed ^ (__VU * 2654435761) ^ (__ITER * 2246822519)) >>> 0;
  const rand = createPrng(iterSeed);
  const op = pickOperation(rand(), config.mix);

  const users = fixtures.users;
  const products = fixtures.products;
  const user = users[Math.floor(rand() * users.length)];
  const product = products[Math.floor(rand() * products.length)];

  let res;
  if (op === 'browse') {
    res = http.get(`${config.gatewayUrl}/products`, {
      tags: { endpoint: 'browse' }
    });
    check(res, { 'browse status 200': (r) => r.status === 200 });
  } else if (op === 'auth') {
    res = http.post(
      `${config.gatewayUrl}/auth/login`,
      JSON.stringify({ email: user.email }),
      {
        headers: { 'Content-Type': 'application/json' },
        tags: { endpoint: 'auth' }
      }
    );
    check(res, { 'auth status 200': (r) => r.status === 200 });
    // A session is used after it is created, which is what reads the session cache.
    const token = res.status === 200 ? res.json('token') : null;
    if (token) {
      http.get(`${config.gatewayUrl}/auth/verify`, {
        headers: { Authorization: `Bearer ${token}` },
        tags: { endpoint: 'auth_verify' }
      });
    }
  } else if (op === 'checkout') {
    const qty = 1 + Math.floor(rand() * 2);
    res = http.post(
      `${config.gatewayUrl}/checkout`,
      JSON.stringify({
        user_email: user.email,
        items: [{ product_id: product.id, quantity: qty }]
      }),
      {
        headers: { 'Content-Type': 'application/json' },
        tags: { endpoint: 'checkout' }
      }
    );
    if (res.status === 201 || res.status === 502) {
      try {
        const parsed = res.json();
        if (parsed && typeof parsed.order_ref === 'string') {
          recentOrderRefs.push(parsed.order_ref);
          if (recentOrderRefs.length > 50) {
            recentOrderRefs.shift();
          }
        }
      } catch {
        // ignore non-JSON responses
      }
    }
    check(res, { 'checkout handled': (r) => r.status === 201 || r.status === 502 });
  } else {
    const ref =
      recentOrderRefs.length > 0
        ? recentOrderRefs[Math.floor(rand() * recentOrderRefs.length)]
        : 'ord-nonexistent-seed';
    res = http.get(`${config.gatewayUrl}/orders/${encodeURIComponent(ref)}`, {
      tags: { endpoint: 'order_lookup' }
    });
    check(res, { 'order lookup 200 or 404': (r) => r.status === 200 || r.status === 404 });
  }

  recordStatus(res.status);
}

export function handleSummary(data) {
  const summary = buildSummary(data, config);
  const serialized = JSON.stringify(summary, null, 2);
  return {
    stdout: `${serialized}\n`,
    [config.summaryPath]: serialized
  };
}
