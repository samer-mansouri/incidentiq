import { createHash, randomBytes } from 'node:crypto';
import type http from 'node:http';
import {
  checkDbReady,
  createServiceServer,
  HttpError,
  readJsonBody,
  sendJson,
  type Logger,
  type SimDb
} from '@incidentiq/sim-shared';

export interface DemoUserRow {
  id: string;
  email: string;
  display_name: string;
}

interface SessionUserRow extends DemoUserRow {
  expires_at: string | Date;
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function extractBearerToken(headers: http.IncomingHttpHeaders): string | null {
  const auth = headers['authorization'];
  const rawAuth = Array.isArray(auth) ? auth[0] : auth;
  if (rawAuth && rawAuth.toLowerCase().startsWith('bearer ')) {
    return rawAuth.slice(7).trim() || null;
  }
  const sessionHeader = headers['x-session-token'];
  const rawSession = Array.isArray(sessionHeader) ? sessionHeader[0] : sessionHeader;
  return rawSession?.trim() || null;
}

export type AuthFaultMode = 'none' | 'cache_unavailable';

export interface AuthFaultState {
  mode: AuthFaultMode;
  statusCode: number;
  fallbackLatencyMs: number;
  failRequests: boolean;
  expiresAtMs: number | null;
}

const DEFAULT_AUTH_FAULT: AuthFaultState = {
  mode: 'none',
  statusCode: 503,
  fallbackLatencyMs: 0,
  failRequests: false,
  expiresAtMs: null
};

interface CachedSessionEntry {
  user: DemoUserRow;
  expiresAtIso: string;
  expiresAtMs: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function clampInt(val: unknown, fallback: number, min: number, max: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  return Math.min(Math.max(Math.trunc(val), min), max);
}

export function createAuthServer(options: { db: SimDb; logger: Logger }): http.Server {
  const { db, logger } = options;

  let faultState: AuthFaultState = { ...DEFAULT_AUTH_FAULT };
  const sessionCache = new Map<string, CachedSessionEntry>();

  function getActiveFault(): AuthFaultState {
    if (
      faultState.mode !== 'none' &&
      faultState.expiresAtMs !== null &&
      Date.now() > faultState.expiresAtMs
    ) {
      faultState = { ...DEFAULT_AUTH_FAULT };
    }
    return faultState;
  }

  function formatFaultResponse(state: AuthFaultState) {
    return {
      active: state.mode !== 'none',
      mode: state.mode,
      status_code: state.statusCode,
      fallback_latency_ms: state.fallbackLatencyMs,
      fail_requests: state.failRequests,
      expires_at: state.expiresAtMs ? new Date(state.expiresAtMs).toISOString() : null
    };
  }

  function setCacheEntry(tokenHash: string, entry: CachedSessionEntry): void {
    if (sessionCache.size >= 1000) {
      const oldestKey = sessionCache.keys().next().value;
      if (oldestKey !== undefined) {
        sessionCache.delete(oldestKey);
      }
    }
    sessionCache.set(tokenHash, entry);
  }

  return createServiceServer({
    serviceName: 'sim-auth',
    logger,
    readinessCheck: () => checkDbReady(db),
    handler: async ({ req, res, url, traceCtx }) => {
      if (req.method === 'GET' && url.pathname === '/internal/fault') {
        sendJson(res, 200, formatFaultResponse(getActiveFault()), traceCtx);
        return;
      }

      if (req.method === 'POST' && url.pathname === '/internal/fault') {
        const body = await readJsonBody<{
          mode?: unknown;
          status_code?: unknown;
          fallback_latency_ms?: unknown;
          latency_ms?: unknown;
          fail_requests?: unknown;
          duration_seconds?: unknown;
        }>(req);

        const mode = body.mode;
        if (mode !== 'none' && mode !== 'cache_unavailable') {
          throw new HttpError(400, 'invalid_request', 'mode must be none or cache_unavailable');
        }

        const durationSeconds = clampInt(body.duration_seconds, 60, 1, 300);
        const statusCode = clampInt(body.status_code, 503, 500, 599);
        const rawLatency = body.fallback_latency_ms ?? body.latency_ms;
        const fallbackLatencyMs = clampInt(rawLatency, 400, 0, 10_000);
        const failRequests = body.fail_requests === true;

        faultState =
          mode === 'none'
            ? { ...DEFAULT_AUTH_FAULT }
            : {
                mode,
                statusCode,
                fallbackLatencyMs,
                failRequests,
                expiresAtMs: Date.now() + durationSeconds * 1000
              };

        if (faultState.mode === 'cache_unavailable') {
          sessionCache.clear();
        }

        logger.info('Auth simulation policy updated', traceCtx, {
          active: faultState.mode !== 'none'
        });

        sendJson(res, 200, formatFaultResponse(faultState), traceCtx);
        return;
      }

      if (req.method === 'DELETE' && url.pathname === '/internal/fault') {
        faultState = { ...DEFAULT_AUTH_FAULT };
        logger.info('Auth simulation policy cleared', traceCtx, { active: false });
        sendJson(res, 200, { active: false, mode: 'none' }, traceCtx);
        return;
      }

      if (req.method === 'POST' && url.pathname === '/auth/login') {
        const body = await readJsonBody<{ email?: unknown }>(req);
        if (typeof body.email !== 'string' || !body.email.includes('@')) {
          throw new HttpError(400, 'invalid_request', 'Valid email is required');
        }
        const email = body.email.trim().toLowerCase();

        const userRes = await db.query<DemoUserRow>(
          'SELECT id, email, display_name FROM simulation.demo_users WHERE email = $1',
          [email]
        );
        const user = userRes.rows[0];
        if (!user) {
          throw new HttpError(401, 'invalid_credentials', 'Demo user not found');
        }

        const token = randomBytes(32).toString('hex');
        const tokenHash = hashToken(token);
        const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

        await db.query(
          `INSERT INTO simulation.demo_sessions (demo_user_id, token_hash, expires_at)
           VALUES ($1, $2, $3)`,
          [user.id, tokenHash, expiresAt.toISOString()]
        );

        if (getActiveFault().mode === 'none') {
          setCacheEntry(tokenHash, {
            user,
            expiresAtIso: expiresAt.toISOString(),
            expiresAtMs: expiresAt.getTime()
          });
        }

        logger.info('Demo session created', traceCtx, { user_id: user.id });
        sendJson(
          res,
          200,
          {
            token,
            user,
            expires_at: expiresAt.toISOString()
          },
          traceCtx
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/auth/verify') {
        const token = extractBearerToken(req.headers);
        if (!token) {
          throw new HttpError(401, 'unauthorized', 'Missing session token');
        }
        const tokenHash = hashToken(token);
        const activeFault = getActiveFault();

        if (activeFault.mode === 'cache_unavailable') {
          logger.warn('Auth session cache unavailable; using fallback store', traceCtx, {
            cache_status: 'unavailable',
            fallback_latency_ms: activeFault.fallbackLatencyMs
          });
          if (activeFault.fallbackLatencyMs > 0) {
            await sleep(activeFault.fallbackLatencyMs);
          }
          if (activeFault.failRequests) {
            throw new HttpError(
              activeFault.statusCode,
              'cache_unavailable',
              'Simulated auth session cache failure'
            );
          }
        } else {
          const cached = sessionCache.get(tokenHash);
          if (cached && cached.expiresAtMs > Date.now()) {
            sendJson(
              res,
              200,
              {
                valid: true,
                user: cached.user,
                expires_at: cached.expiresAtIso
              },
              traceCtx
            );
            return;
          }
          sessionCache.delete(tokenHash);
        }

        const sessionRes = await db.query<SessionUserRow>(
          `SELECT s.expires_at, u.id, u.email, u.display_name
           FROM simulation.demo_sessions s
           JOIN simulation.demo_users u ON u.id = s.demo_user_id
           WHERE s.token_hash = $1 AND s.expires_at > now()`,
          [tokenHash]
        );
        const row = sessionRes.rows[0];
        if (!row) {
          throw new HttpError(401, 'unauthorized', 'Invalid or expired session');
        }

        const expiresAt =
          row.expires_at instanceof Date ? row.expires_at.toISOString() : String(row.expires_at);
        const user: DemoUserRow = {
          id: row.id,
          email: row.email,
          display_name: row.display_name
        };

        if (activeFault.mode === 'none') {
          setCacheEntry(tokenHash, {
            user,
            expiresAtIso: expiresAt,
            expiresAtMs: new Date(expiresAt).getTime()
          });
        }

        sendJson(
          res,
          200,
          {
            valid: true,
            user,
            expires_at: expiresAt
          },
          traceCtx
        );
      }
    }
  });
}
