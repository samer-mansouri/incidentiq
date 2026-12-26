import { CanActivate, ExecutionContext, HttpStatus, Injectable } from '@nestjs/common';
import type { Request } from 'express';
import * as jwt from 'jsonwebtoken';
import { ApiException } from '../common/api-exception';

export interface ToolRequest extends Request {
  toolClaims?: { projectId: string; sessionId: string };
}

/** Tool tokens are bound to one project and one session; every claim is mandatory. */
@Injectable()
export class ToolTokenGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<ToolRequest>();
    const header = req.headers.authorization ?? '';
    const secret = process.env.INTERNAL_SERVICE_JWT_SECRET;
    if (!secret || !header.startsWith('Bearer ')) throw this.denied(HttpStatus.UNAUTHORIZED, 'Tool token is required');
    let claims: jwt.JwtPayload;
    try {
      claims = jwt.verify(header.slice(7).trim(), secret, {
        algorithms: ['HS256'],
        audience: 'platform-api',
        issuer: 'incidentiq-ai-engine',
        maxAge: '5m',
      }) as jwt.JwtPayload;
    } catch {
      throw this.denied(HttpStatus.UNAUTHORIZED, 'Tool token is invalid or expired');
    }
    if (
      claims.scope !== 'investigation:tools' ||
      typeof claims.project_id !== 'string' ||
      typeof claims.session_id !== 'string' ||
      claims.session_id !== req.params.id
    ) {
      throw this.denied(HttpStatus.FORBIDDEN, 'Tool token does not cover this session');
    }
    req.toolClaims = { projectId: claims.project_id, sessionId: claims.session_id };
    return true;
  }

  private denied(status: HttpStatus, message: string) {
    return new ApiException(status, status === HttpStatus.UNAUTHORIZED ? 'UNAUTHORIZED' : 'FORBIDDEN', message);
  }
}
