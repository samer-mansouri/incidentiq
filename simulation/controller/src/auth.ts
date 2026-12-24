import { createHmac, timingSafeEqual } from 'node:crypto';
import type http from 'node:http';
import { HttpError } from '@incidentiq/sim-shared';

export interface OperatorClaims {
  sub: string;
  role?: string;
  roles?: string[];
  scope?: string;
  exp?: number;
  iat?: number;
}

function base64UrlEncode(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function base64UrlDecode(input: string): Buffer {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (input.length % 4)) % 4);
  return Buffer.from(padded, 'base64');
}

export function signOperatorJwt(
  payload: Omit<OperatorClaims, 'iat' | 'exp'> & { ttlSeconds?: number },
  secret: string
): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const { ttlSeconds = 900, ...rest } = payload;
  const fullPayload: OperatorClaims = {
    ...rest,
    iat: nowSec,
    exp: nowSec + ttlSeconds
  };
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = base64UrlEncode(JSON.stringify(fullPayload));
  const signingInput = `${header}.${body}`;
  const sig = base64UrlEncode(createHmac('sha256', secret).update(signingInput).digest());
  return `${signingInput}.${sig}`;
}

export function verifyHs256Jwt(token: string, secret: string): OperatorClaims {
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new HttpError(401, 'unauthorized', 'Malformed JWT');
  }
  const [headerB64, payloadB64, sigB64] = parts as [string, string, string];

  let header: { alg?: string };
  try {
    header = JSON.parse(base64UrlDecode(headerB64).toString('utf8')) as { alg?: string };
  } catch {
    throw new HttpError(401, 'unauthorized', 'Invalid JWT header');
  }
  if (header.alg !== 'HS256') {
    throw new HttpError(401, 'unauthorized', 'Unsupported JWT algorithm');
  }

  const expectedSig = createHmac('sha256', secret).update(`${headerB64}.${payloadB64}`).digest();
  const actualSig = base64UrlDecode(sigB64);
  if (expectedSig.length !== actualSig.length || !timingSafeEqual(expectedSig, actualSig)) {
    throw new HttpError(401, 'unauthorized', 'Invalid JWT signature');
  }

  let claims: OperatorClaims;
  try {
    claims = JSON.parse(base64UrlDecode(payloadB64).toString('utf8')) as OperatorClaims;
  } catch {
    throw new HttpError(401, 'unauthorized', 'Invalid JWT payload');
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof claims.exp === 'number' && nowSec >= claims.exp) {
    throw new HttpError(401, 'unauthorized', 'JWT expired');
  }

  return claims;
}

export function hasDemoOperatorAccess(claims: OperatorClaims): boolean {
  const allowedRoles = new Set(['demo-operator', 'admin']);
  if (typeof claims.role === 'string' && allowedRoles.has(claims.role)) {
    return true;
  }
  if (Array.isArray(claims.roles) && claims.roles.some((r) => allowedRoles.has(r))) {
    return true;
  }
  if (typeof claims.scope === 'string') {
    const scopes = claims.scope.split(/\s+/);
    if (scopes.includes('demo-operator') || scopes.includes('demo:control')) {
      return true;
    }
  }
  return false;
}

export function authenticateDemoOperator(
  headers: http.IncomingHttpHeaders,
  jwtSecret: string,
  staticOperatorToken?: string
): OperatorClaims {
  const rawAuth = headers['authorization'];
  const headerValue = Array.isArray(rawAuth) ? rawAuth[0] : rawAuth;
  if (!headerValue || !headerValue.toLowerCase().startsWith('bearer ')) {
    throw new HttpError(401, 'unauthorized', 'Missing Bearer token');
  }
  const token = headerValue.slice(7).trim();
  if (!token) {
    throw new HttpError(401, 'unauthorized', 'Empty Bearer token');
  }

  if (staticOperatorToken && staticOperatorToken.length > 0) {
    const a = Buffer.from(token, 'utf8');
    const b = Buffer.from(staticOperatorToken, 'utf8');
    if (a.length === b.length && timingSafeEqual(a, b)) {
      return { sub: 'demo-operator-token', role: 'demo-operator' };
    }
  }

  const claims = verifyHs256Jwt(token, jwtSecret);
  if (!hasDemoOperatorAccess(claims)) {
    throw new HttpError(403, 'forbidden', 'demo-operator role required');
  }
  return claims;
}
