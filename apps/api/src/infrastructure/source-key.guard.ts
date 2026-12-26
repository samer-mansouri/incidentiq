import { CanActivate, ExecutionContext, HttpStatus, Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { Request } from 'express';
import { ApiException } from '../common/api-exception';
import { DatabaseService } from '../database/database.service';

export interface SourceContext {
  sourceId: string;
  projectId: string;
  sourceType: string;
  sourceInstance: string;
  environment: string;
  cluster: string | null;
}

export interface SourceAuthenticatedRequest extends Request {
  sourceContext?: SourceContext;
}

export const hashKey = (raw: string) => createHash('sha256').update(raw).digest('hex');

@Injectable()
export class SourceKeyGuard implements CanActivate {
  constructor(private readonly db: DatabaseService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<SourceAuthenticatedRequest>();
    const raw = req.headers['x-source-key'];
    if (typeof raw !== 'string' || !raw.trim()) {
      throw new ApiException(HttpStatus.UNAUTHORIZED, 'UNAUTHORIZED', 'Source key is required');
    }
    const res = await this.db.query<{
      id: string; project_id: string; source_type: string; source_instance: string;
      environment: string; cluster: string | null; revoked_at: Date | null;
    }>(
      `SELECT id, project_id, source_type, source_instance, environment, cluster, revoked_at
       FROM platform.event_sources
       WHERE key_hash = $1 OR (previous_key_hash = $1 AND previous_key_expires_at > now())
       LIMIT 1`,
      [hashKey(raw.trim())],
    );
    const row = res.rows[0];
    if (!row || row.revoked_at) {
      throw new ApiException(HttpStatus.UNAUTHORIZED, 'INVALID_SOURCE_KEY', 'Source key is invalid or revoked');
    }
    req.sourceContext = {
      sourceId: row.id,
      projectId: row.project_id,
      sourceType: row.source_type,
      sourceInstance: row.source_instance,
      environment: row.environment,
      cluster: row.cluster,
    };
    return true;
  }
}
