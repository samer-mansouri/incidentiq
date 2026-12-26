import { createHash, randomBytes } from 'node:crypto';
import type http from 'node:http';
import {
  createServiceServer,
  HttpError,
  readJsonBody,
  sendJson,
  type Logger,
  type SpanRecorder
} from '@incidentiq/sim-shared';

export type FaultMode =
  | 'none'
  | 'error_503'
  | 'latency'
  | 'error_rate'
  | 'memory_pressure'
  | 'cpu_pressure';

export interface FaultState {
  mode: FaultMode;
  statusCode: number;
  latencyMs: number;
  errorRate: number;
  seed: number;
  memoryMb: number;
  holdMs: number;
  cpuIterations: number;
  expiresAtMs: number | null;
}

const DEFAULT_FAULT: FaultState = {
  mode: 'none',
  statusCode: 503,
  latencyMs: 0,
  errorRate: 0,
  seed: 42,
  memoryMb: 32,
  holdMs: 200,
  cpuIterations: 50_000,
  expiresAtMs: null
};

const MAX_MEMORY_BYTES = 64 * 1024 * 1024;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function clampInt(val: unknown, fallback: number, min: number, max: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  return Math.min(Math.max(Math.trunc(val), min), max);
}

function clampFloat(val: unknown, fallback: number, min: number, max: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  return Math.min(Math.max(val, min), max);
}

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function runBoundedHashing(iterations: number, seed: string): string {
  let digest = seed;
  for (let i = 0; i < iterations; i++) {
    digest = createHash('sha256').update(digest).digest('hex');
  }
  return digest;
}

export function createPaymentServer(options: {
  logger: Logger;
  spanRecorder?: SpanRecorder;
}): http.Server {
  const { logger, spanRecorder } = options;

  let faultState: FaultState = { ...DEFAULT_FAULT };
  let nextRandom = createMulberry32(DEFAULT_FAULT.seed);
  let activeAllocatedBytes = 0;

  function getActiveFault(): FaultState {
    if (
      faultState.mode !== 'none' &&
      faultState.expiresAtMs !== null &&
      Date.now() > faultState.expiresAtMs
    ) {
      faultState = { ...DEFAULT_FAULT };
    }
    return faultState;
  }

  function formatFaultResponse(state: FaultState) {
    return {
      active: state.mode !== 'none',
      mode: state.mode,
      status_code: state.statusCode,
      latency_ms: state.latencyMs,
      error_rate: state.errorRate,
      seed: state.seed,
      memory_mb: state.memoryMb,
      hold_ms: state.holdMs,
      cpu_iterations: state.cpuIterations,
      expires_at: state.expiresAtMs ? new Date(state.expiresAtMs).toISOString() : null
    };
  }

  return createServiceServer({
    serviceName: 'sim-payment',
    logger,
    spanRecorder,
    handler: async ({ req, res, url, traceCtx }) => {
      if (req.method === 'GET' && url.pathname === '/internal/fault') {
        sendJson(res, 200, formatFaultResponse(getActiveFault()), traceCtx);
        return;
      }

      if (req.method === 'POST' && url.pathname === '/internal/fault') {
        const body = await readJsonBody<{
          mode?: unknown;
          status_code?: unknown;
          latency_ms?: unknown;
          error_rate?: unknown;
          seed?: unknown;
          memory_mb?: unknown;
          hold_ms?: unknown;
          cpu_iterations?: unknown;
          duration_seconds?: unknown;
        }>(req);

        const mode = body.mode;
        if (
          mode !== 'none' &&
          mode !== 'error_503' &&
          mode !== 'latency' &&
          mode !== 'error_rate' &&
          mode !== 'memory_pressure' &&
          mode !== 'cpu_pressure'
        ) {
          throw new HttpError(
            400,
            'invalid_request',
            'mode must be none, error_503, latency, error_rate, memory_pressure, or cpu_pressure'
          );
        }

        const durationSeconds = clampInt(body.duration_seconds, 60, 1, 300);
        const statusCode = clampInt(body.status_code, 503, 500, 599);
        const latencyMs = clampInt(body.latency_ms, 500, 0, 10_000);
        const errorRate = clampFloat(body.error_rate, 0.15, 0, 1);
        const seed = clampInt(body.seed, 42, -2_147_483_648, 2_147_483_647);
        const memoryMb = clampInt(body.memory_mb, 32, 1, 64);
        const holdMs = clampInt(body.hold_ms, 200, 10, 2000);
        const cpuIterations = clampInt(body.cpu_iterations, 50_000, 1_000, 250_000);

        faultState =
          mode === 'none'
            ? { ...DEFAULT_FAULT }
            : {
                mode,
                statusCode,
                latencyMs,
                errorRate,
                seed,
                memoryMb,
                holdMs,
                cpuIterations,
                expiresAtMs: Date.now() + durationSeconds * 1000
              };

        if (faultState.mode === 'error_rate') {
          nextRandom = createMulberry32(seed);
        }

        logger.info('Payment service configuration updated', traceCtx, {
          active: faultState.mode !== 'none'
        });

        sendJson(res, 200, formatFaultResponse(faultState), traceCtx);
        return;
      }

      if (req.method === 'DELETE' && url.pathname === '/internal/fault') {
        faultState = { ...DEFAULT_FAULT };
        logger.info('Payment service configuration reset', traceCtx, { active: false });
        sendJson(res, 200, { active: false, mode: 'none' }, traceCtx);
        return;
      }

      if (req.method === 'POST' && url.pathname === '/payments/authorize') {
        const body = await readJsonBody<{
          order_ref?: unknown;
          amount_cents?: unknown;
          currency?: unknown;
        }>(req);

        if (typeof body.order_ref !== 'string' || body.order_ref.trim().length === 0) {
          throw new HttpError(400, 'invalid_request', 'order_ref is required');
        }
        if (
          typeof body.amount_cents !== 'number' ||
          !Number.isInteger(body.amount_cents) ||
          body.amount_cents < 0
        ) {
          throw new HttpError(400, 'invalid_request', 'amount_cents must be a non-negative integer');
        }

        const orderRef = body.order_ref.trim();
        const activeFault = getActiveFault();

        if (activeFault.mode === 'latency' && activeFault.latencyMs > 0) {
          await sleep(activeFault.latencyMs);
        }

        if (activeFault.mode === 'cpu_pressure') {
          const cpuStart = Date.now();
          runBoundedHashing(activeFault.cpuIterations, orderRef);
          logger.warn('Elevated CPU latency during payment processing', traceCtx, {
            order_ref: orderRef,
            duration_ms: Date.now() - cpuStart
          });
        }

        let allocatedBuffer: Buffer | null = null;
        let allocatedBytes = 0;
        if (activeFault.mode === 'memory_pressure') {
          const requestedBytes = Math.min(activeFault.memoryMb * 1024 * 1024, MAX_MEMORY_BYTES);
          const availableBytes = Math.max(0, MAX_MEMORY_BYTES - activeAllocatedBytes);
          allocatedBytes = Math.min(requestedBytes, availableBytes);
          if (allocatedBytes > 0) {
            allocatedBuffer = Buffer.alloc(allocatedBytes, 1);
            activeAllocatedBytes += allocatedBytes;
            logger.warn('Elevated memory usage during payment processing', traceCtx, {
              order_ref: orderRef,
              allocated_mb: Math.round(allocatedBytes / (1024 * 1024)),
              active_allocated_mb: Math.round(activeAllocatedBytes / (1024 * 1024))
            });
          }
        }

        try {
          if (allocatedBuffer && activeFault.holdMs > 0) {
            await sleep(activeFault.holdMs);
          }

          if (activeFault.mode === 'error_503') {
            logger.warn('Payment authorization failed due to upstream unavailability', traceCtx, {
              order_ref: orderRef,
              status_code: activeFault.statusCode
            });
            sendJson(
              res,
              activeFault.statusCode,
              {
                error: 'payment_provider_unavailable',
                order_ref: orderRef
              },
              traceCtx
            );
            return;
          }

          if (activeFault.mode === 'error_rate' && nextRandom() < activeFault.errorRate) {
            logger.warn('Payment authorization failed due to upstream error', traceCtx, {
              order_ref: orderRef,
              status_code: activeFault.statusCode,
              error_code: 'upstream_error'
            });
            sendJson(
              res,
              activeFault.statusCode,
              {
                error: 'payment_provider_error',
                order_ref: orderRef
              },
              traceCtx
            );
            return;
          }

          const paymentRef = `pay_sim_${randomBytes(8).toString('hex')}`;
          const currency =
            typeof body.currency === 'string' && body.currency.trim() ? body.currency.trim() : 'USD';

          logger.info('Payment authorized', traceCtx, {
            order_ref: orderRef,
            payment_ref: paymentRef,
            amount_cents: body.amount_cents
          });

          sendJson(
            res,
            200,
            {
              authorized: true,
              payment_ref: paymentRef,
              order_ref: orderRef,
              amount_cents: body.amount_cents,
              currency
            },
            traceCtx
          );
        } finally {
          if (allocatedBuffer) {
            activeAllocatedBytes = Math.max(0, activeAllocatedBytes - allocatedBytes);
            allocatedBuffer = null;
          }
        }
      }
    }
  });
}
