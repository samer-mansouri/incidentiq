import {
  CanActivate,
  ExecutionContext,
  HttpStatus,
  Injectable,
} from '@nestjs/common';
import * as jwt from 'jsonwebtoken';
import type { Request } from 'express';
import { ApiException } from '../common/api-exception';
import { loadConfig } from '../config/env';

export interface AuthenticatedUser {
  id: string;
  email: string;
}

export interface AuthenticatedRequest extends Request {
  user?: AuthenticatedUser;
  projectContext?: {
    projectId: string;
    workspaceId: string;
    role: 'admin' | 'incident_lead' | 'engineer';
  };
}

@Injectable()
export class JwtAuthGuard implements CanActivate {
  private readonly secret: string;

  constructor() {
    this.secret = loadConfig().jwtAccessSecret;
  }

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const authHeader = req.header('authorization');
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw new ApiException(
        HttpStatus.UNAUTHORIZED,
        'UNAUTHORIZED',
        'Missing or invalid authorization header',
      );
    }

    const token = authHeader.slice('Bearer '.length).trim();
    if (!token) {
      throw new ApiException(
        HttpStatus.UNAUTHORIZED,
        'UNAUTHORIZED',
        'Missing bearer token',
      );
    }

    try {
      const payload = jwt.verify(token, this.secret, {
        algorithms: ['HS256'],
      }) as jwt.JwtPayload;

      if (
        typeof payload.sub !== 'string' ||
        typeof payload.email !== 'string' ||
        payload.type !== 'access'
      ) {
        throw new ApiException(
          HttpStatus.UNAUTHORIZED,
          'INVALID_TOKEN',
          'Invalid access token payload',
        );
      }

      req.user = {
        id: payload.sub,
        email: payload.email,
      };
      return true;
    } catch (err) {
      if (err instanceof ApiException) {
        throw err;
      }
      throw new ApiException(
        HttpStatus.UNAUTHORIZED,
        'INVALID_TOKEN',
        'Access token is invalid or expired',
      );
    }
  }
}
