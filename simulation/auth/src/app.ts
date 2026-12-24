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

export function createAuthServer(options: { db: SimDb; logger: Logger }): http.Server {
  const { db, logger } = options;

  return createServiceServer({
    serviceName: 'sim-auth',
    logger,
    readinessCheck: () => checkDbReady(db),
    handler: async ({ req, res, url, traceCtx }) => {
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

        sendJson(
          res,
          200,
          {
            valid: true,
            user: {
              id: row.id,
              email: row.email,
              display_name: row.display_name
            },
            expires_at: expiresAt
          },
          traceCtx
        );
      }
    }
  });
}
