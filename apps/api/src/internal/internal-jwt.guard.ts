import {
  CanActivate,
  ExecutionContext,
  HttpStatus,
  Injectable,
} from '@nestjs/common';
import * as jwt from 'jsonwebtoken';
import type { Request } from 'express';
import { ApiException } from '../common/api-exception';

const ALLOWED_ROLES = new Set([
  'internal_service',
  'ai-engine',
  'worker',
  'service',
]);

const ALLOWED_AUDIENCES = new Set([
  'platform-api',
  'incidentiq-api',
  'api',
]);

const REQUIRED_SCOPES = new Set([
  'context:read',
  'chunks:search',
  'internal:read',
  'investigations:execute',
  'investigations:context:read',
  'knowledge:search',
  '*',
]);

export interface InternalServiceIdentity {
  subject: string;
  issuer: string | null;
  claims: Record<string, unknown>;
}

export interface InternalRequest extends Request {
  internalService?: InternalServiceIdentity;
}

@Injectable()
export class InternalJwtGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<InternalRequest>();
    const secret = process.env.INTERNAL_SERVICE_JWT_SECRET ?? '';
    if (!secret) {
      throw new ApiException(
        HttpStatus.INTERNAL_SERVER_ERROR,
        'AUTH_MISCONFIGURED',
        'Internal service JWT secret is not configured',
      );
    }

    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw new ApiException(
        HttpStatus.UNAUTHORIZED,
        'UNAUTHORIZED',
        'Missing or malformed Bearer authorization header',
      );
    }

    const token = authHeader.slice('Bearer '.length).trim();
    if (!token) {
      throw new ApiException(
        HttpStatus.UNAUTHORIZED,
        'UNAUTHORIZED',
        'Empty Bearer token',
      );
    }

    let claims: jwt.JwtPayload;
    try {
      const decoded = jwt.verify(token, secret, {
        algorithms: ['HS256'],
      });
      if (typeof decoded === 'string' || !decoded || !decoded.sub || !decoded.exp) {
        throw new ApiException(
          HttpStatus.UNAUTHORIZED,
          'INVALID_TOKEN',
          'Internal service token missing required claims',
        );
      }
      claims = decoded;
    } catch (err) {
      if (err instanceof ApiException) {
        throw err;
      }
      if (err instanceof jwt.TokenExpiredError) {
        throw new ApiException(
          HttpStatus.UNAUTHORIZED,
          'TOKEN_EXPIRED',
          'Internal service token has expired',
        );
      }
      throw new ApiException(
        HttpStatus.UNAUTHORIZED,
        'INVALID_TOKEN',
        'Invalid internal service token',
      );
    }

    if (claims.aud !== undefined) {
      const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
      if (!audiences.some((a) => ALLOWED_AUDIENCES.has(a))) {
        throw new ApiException(
          HttpStatus.FORBIDDEN,
          'FORBIDDEN',
          'Token audience is not permitted for internal API',
        );
      }
    }

    const role = claims['role'];
    if (role !== undefined && (typeof role !== 'string' || !ALLOWED_ROLES.has(role))) {
      throw new ApiException(
        HttpStatus.FORBIDDEN,
        'FORBIDDEN',
        'Token role is not permitted for internal API',
      );
    }

    const scope = claims['scope'];
    if (scope !== undefined) {
      const scopes =
        typeof scope === 'string'
          ? scope.split(/\s+/)
          : Array.isArray(scope)
            ? scope.map(String)
            : [];
      if (!scopes.some((s) => REQUIRED_SCOPES.has(s))) {
        throw new ApiException(
          HttpStatus.FORBIDDEN,
          'FORBIDDEN',
          'Token lacks required internal read scope',
        );
      }
    }

    req.internalService = {
      subject: String(claims.sub),
      issuer: typeof claims.iss === 'string' ? claims.iss : null,
      claims: claims as Record<string, unknown>,
    };

    return true;
  }
}
