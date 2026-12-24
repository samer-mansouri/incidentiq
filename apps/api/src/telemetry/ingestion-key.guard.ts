import {
  CanActivate,
  ExecutionContext,
  HttpStatus,
  Injectable,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { Request } from 'express';
import { ApiException } from '../common/api-exception';
import { DatabaseService } from '../database/database.service';

export interface IngestionKeyContext {
  keyId: string;
  projectId: string;
  scopes: string[];
}

export interface IngestionAuthenticatedRequest extends Request {
  ingestionContext?: IngestionKeyContext;
}

interface IngestionKeyRow {
  id: string;
  project_id: string;
  scopes: string[];
  expires_at: string | Date | null;
  revoked_at: string | Date | null;
}

function extractRawKey(req: Request): string | null {
  const headerKey = req.headers['x-ingestion-key'];
  if (typeof headerKey === 'string' && headerKey.trim()) {
    return headerKey.trim();
  }
  const authHeader = req.headers['authorization'];
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice('Bearer '.length).trim();
    if (token) return token;
  }
  return null;
}

@Injectable()
export class IngestionKeyGuard implements CanActivate {
  constructor(private readonly db: DatabaseService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context
      .switchToHttp()
      .getRequest<IngestionAuthenticatedRequest>();

    const rawKey = extractRawKey(req);
    if (!rawKey) {
      throw new ApiException(
        HttpStatus.UNAUTHORIZED,
        'UNAUTHORIZED',
        'Ingestion key is required',
      );
    }

    const keyHash = createHash('sha256').update(rawKey).digest('hex');
    const res = await this.db.query<IngestionKeyRow>(
      `SELECT id, project_id, scopes, expires_at, revoked_at
       FROM platform.ingestion_keys
       WHERE key_hash = $1
       LIMIT 1`,
      [keyHash],
    );

    const row = res.rows[0];
    if (!row) {
      throw new ApiException(
        HttpStatus.UNAUTHORIZED,
        'INVALID_INGESTION_KEY',
        'Invalid ingestion key',
      );
    }

    if (row.revoked_at) {
      throw new ApiException(
        HttpStatus.UNAUTHORIZED,
        'REVOKED_INGESTION_KEY',
        'Ingestion key has been revoked',
      );
    }

    if (row.expires_at && new Date(row.expires_at).getTime() <= Date.now()) {
      throw new ApiException(
        HttpStatus.UNAUTHORIZED,
        'EXPIRED_INGESTION_KEY',
        'Ingestion key has expired',
      );
    }

    if (!Array.isArray(row.scopes) || !row.scopes.includes('telemetry:write')) {
      throw new ApiException(
        HttpStatus.FORBIDDEN,
        'INSUFFICIENT_SCOPE',
        'Ingestion key lacks telemetry:write scope',
      );
    }

    req.ingestionContext = {
      keyId: row.id,
      projectId: row.project_id,
      scopes: row.scopes,
    };

    return true;
  }
}
