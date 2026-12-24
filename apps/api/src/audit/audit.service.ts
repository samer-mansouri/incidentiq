import { Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { decodeCursor, encodeCursor } from '../common/cursor';
import { DatabaseService } from '../database/database.service';

export interface AuditEventInput {
  workspaceId?: string | null;
  projectId?: string | null;
  actorId?: string | null;
  actorType: 'user' | 'worker' | 'ingestion_key' | 'system';
  action: string;
  resourceType: string;
  resourceId?: string | null;
  metadata?: Record<string, unknown>;
}

export interface AuditEventRecord {
  id: string;
  workspace_id: string | null;
  project_id: string | null;
  actor_id: string | null;
  actor_type: string;
  action: string;
  resource_type: string;
  resource_id: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
}

export interface CursorPage<T> {
  items: T[];
  next_cursor: string | null;
  has_more: boolean;
}

@Injectable()
export class AuditService {
  constructor(private readonly db: DatabaseService) {}

  async recordEvent(
    input: AuditEventInput,
    client?: PoolClient,
  ): Promise<void> {
    const sql = `INSERT INTO platform.audit_events
         (workspace_id, project_id, actor_id, actor_type, action, resource_type, resource_id, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`;
    const params = [
      input.workspaceId ?? null,
      input.projectId ?? null,
      input.actorId ?? null,
      input.actorType,
      input.action,
      input.resourceType,
      input.resourceId ?? null,
      JSON.stringify(input.metadata ?? {}),
    ];
    if (client) {
      await client.query(sql, params);
    } else {
      await this.db.query(sql, params);
    }
  }

  async listProjectAudit(
    projectId: string,
    limit = 50,
    cursor?: string,
  ): Promise<CursorPage<AuditEventRecord>> {
    const safeLimit = Math.min(Math.max(limit, 1), 100);
    const params: unknown[] = [projectId];
    let cursorClause = '';

    if (cursor) {
      const decoded = decodeCursor(cursor);
      if (decoded) {
        params.push(decoded.ts, decoded.id);
        cursorClause = `AND (created_at, id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`;
      }
    }

    params.push(safeLimit + 1);
    const result = await this.db.query<AuditEventRecord>(
      `SELECT id, workspace_id, project_id, actor_id, actor_type, action, resource_type, resource_id, metadata, created_at
       FROM platform.audit_events
       WHERE project_id = $1 ${cursorClause}
       ORDER BY created_at DESC, id DESC
       LIMIT $${params.length}`,
      params,
    );

    const hasMore = result.rows.length > safeLimit;
    const rows = hasMore ? result.rows.slice(0, safeLimit) : result.rows;
    const items = rows.map((row) => ({
      ...row,
      created_at: new Date(row.created_at).toISOString(),
    }));
    const last = items[items.length - 1];

    return {
      items,
      next_cursor:
        hasMore && last
          ? encodeCursor({ ts: last.created_at, id: last.id })
          : null,
      has_more: hasMore,
    };
  }
}
