import { randomBytes } from 'node:crypto';
import type http from 'node:http';
import {
  createServiceServer,
  HttpError,
  readJsonBody,
  sendJson,
  type Logger
} from '@incidentiq/sim-shared';

export type FaultMode = 'none' | 'error_503' | 'latency';

export interface FaultState {
  mode: FaultMode;
  statusCode: number;
  latencyMs: number;
  expiresAtMs: number | null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createPaymentServer(options: { logger: Logger }): http.Server {
  const { logger } = options;

  let faultState: FaultState = {
    mode: 'none',
    statusCode: 503,
    latencyMs: 0,
    expiresAtMs: null
  };

  function getActiveFault(): FaultState {
    if (faultState.mode !== 'none' && faultState.expiresAtMs !== null && Date.now() > faultState.expiresAtMs) {
      faultState = { mode: 'none', statusCode: 503, latencyMs: 0, expiresAtMs: null };
    }
    return faultState;
  }

  return createServiceServer({
    serviceName: 'sim-payment',
    logger,
    handler: async ({ req, res, url, traceCtx }) => {
      if (req.method === 'GET' && url.pathname === '/internal/fault') {
        const current = getActiveFault();
        sendJson(
          res,
          200,
          {
            active: current.mode !== 'none',
            mode: current.mode,
            status_code: current.statusCode,
            latency_ms: current.latencyMs,
            expires_at: current.expiresAtMs ? new Date(current.expiresAtMs).toISOString() : null
          },
          traceCtx
        );
        return;
      }

      if (req.method === 'POST' && url.pathname === '/internal/fault') {
        const body = await readJsonBody<{
          mode?: unknown;
          status_code?: unknown;
          latency_ms?: unknown;
          duration_seconds?: unknown;
        }>(req);

        const mode = body.mode;
        if (mode !== 'none' && mode !== 'error_503' && mode !== 'latency') {
          throw new HttpError(400, 'invalid_request', 'mode must be none, error_503, or latency');
        }

        const durationSeconds =
          typeof body.duration_seconds === 'number' && Number.isFinite(body.duration_seconds)
            ? Math.min(Math.max(Math.trunc(body.duration_seconds), 1), 300)
            : 60;
        const statusCode =
          typeof body.status_code === 'number' && Number.isInteger(body.status_code)
            ? Math.min(Math.max(body.status_code, 500), 599)
            : 503;
        const latencyMs =
          typeof body.latency_ms === 'number' && Number.isFinite(body.latency_ms)
            ? Math.min(Math.max(Math.trunc(body.latency_ms), 0), 10_000)
            : 500;

        faultState =
          mode === 'none'
            ? { mode: 'none', statusCode: 503, latencyMs: 0, expiresAtMs: null }
            : {
                mode,
                statusCode,
                latencyMs,
                expiresAtMs: Date.now() + durationSeconds * 1000
              };

        logger.info('Payment simulation policy updated', traceCtx, {
          active: faultState.mode !== 'none'
        });

        sendJson(
          res,
          200,
          {
            active: faultState.mode !== 'none',
            mode: faultState.mode,
            status_code: faultState.statusCode,
            latency_ms: faultState.latencyMs,
            expires_at: faultState.expiresAtMs ? new Date(faultState.expiresAtMs).toISOString() : null
          },
          traceCtx
        );
        return;
      }

      if (req.method === 'DELETE' && url.pathname === '/internal/fault') {
        faultState = { mode: 'none', statusCode: 503, latencyMs: 0, expiresAtMs: null };
        logger.info('Payment simulation policy cleared', traceCtx, { active: false });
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

        const paymentRef = `pay_sim_${randomBytes(8).toString('hex')}`;
        const currency = typeof body.currency === 'string' && body.currency.trim() ? body.currency.trim() : 'USD';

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
      }
    }
  });
}
