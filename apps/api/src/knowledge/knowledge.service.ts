import { HttpStatus, Injectable } from '@nestjs/common';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import Ajv2020 from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import type { ValidateFunction } from 'ajv';
import { AuditService } from '../audit/audit.service';
import { ApiException } from '../common/api-exception';
import { DatabaseService } from '../database/database.service';

export type KnowledgeSourceType =
  | 'runbook'
  | 'code'
  | 'architecture'
  | 'incident_report';

export type KnowledgeSourceStatus =
  | 'pending'
  | 'indexing'
  | 'active'
  | 'failed'
  | 'deactivated';

export interface KnowledgeSourceRecord {
  id: string;
  project_id: string;
  type: KnowledgeSourceType;
  uri: string;
  display_name: string;
  status: KnowledgeSourceStatus;
  active_revision_id: string | null;
}

export interface KnowledgeSearchItem {
  id: string;
  project_id: string;
  source_id: string;
  revision_id: string;
  service_slug: string | null;
  source_type: KnowledgeSourceType;
  path: string;
  line_start: number | null;
  line_end: number | null;
  symbol: string | null;
  heading: string | null;
  text_hash: string;
  text: string;
  score: number;
}

export interface KnowledgeSearchResponse {
  items: KnowledgeSearchItem[];
  query: string;
  total: number;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ALLOWED_SOURCE_TYPES: ReadonlySet<string> = new Set([
  'runbook',
  'code',
  'architecture',
  'incident_report',
]);

function findContractsDir(): string {
  if (process.env.CONTRACTS_DIR) {
    return process.env.CONTRACTS_DIR;
  }
  let dir = __dirname;
  for (let i = 0; i < 8; i++) {
    const candidate = path.join(dir, 'packages', 'contracts');
    if (fs.existsSync(candidate)) {
      return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error('Could not locate packages/contracts directory');
}

const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);
const knowledgeSourceSchema = JSON.parse(
  fs.readFileSync(
    path.join(findContractsDir(), 'schemas', 'knowledge-source.schema.json'),
    'utf8',
  ),
) as Record<string, unknown>;
const validateKnowledgeSource: ValidateFunction<KnowledgeSourceRecord> =
  ajv.compile<KnowledgeSourceRecord>(knowledgeSourceSchema);

@Injectable()
export class KnowledgeService {
  constructor(
    private readonly db: DatabaseService,
    private readonly auditService: AuditService,
  ) {}

  async createSource(
    projectId: string,
    workspaceId: string,
    actorId: string,
    body: Record<string, unknown>,
    correlationId?: string,
  ): Promise<KnowledgeSourceRecord> {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'Request body must be a JSON object',
      );
    }

    const sourceId = randomUUID();
    const candidate: KnowledgeSourceRecord = {
      id: sourceId,
      project_id: projectId,
      type:
        typeof body.type === 'string'
          ? (body.type.trim() as KnowledgeSourceType)
          : ('' as KnowledgeSourceType),
      uri: typeof body.uri === 'string' ? body.uri.trim() : '',
      display_name:
        typeof body.display_name === 'string' ? body.display_name.trim() : '',
      status: 'pending',
      active_revision_id: null,
    };

    const allowedInputKeys = new Set(['type', 'uri', 'display_name']);
    const unknownKeys = Object.keys(body).filter(
      (k) => !allowedInputKeys.has(k),
    );
    if (unknownKeys.length > 0 || !validateKnowledgeSource(candidate)) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'Invalid knowledge source payload',
        unknownKeys.length > 0
          ? { unknown_fields: unknownKeys }
          : { errors: validateKnowledgeSource.errors ?? [] },
      );
    }

    if (
      candidate.uri.includes('\0') ||
      /(?:^|[\\/])\.\.(?:$|[\\/])/.test(candidate.uri) ||
      /^file:/i.test(candidate.uri)
    ) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'Knowledge source URI must not contain path traversal segments or local file schemes',
      );
    }

    const effectiveCorrelationId = correlationId?.trim() || randomUUID();

    return this.db.withTransaction(async (client) => {
      let created: KnowledgeSourceRecord;
      try {
        const res = await client.query<KnowledgeSourceRecord>(
          `INSERT INTO platform.knowledge_sources
             (id, project_id, type, uri, display_name, status, active_revision_id)
           VALUES ($1, $2, $3, $4, $5, 'pending', NULL)
           RETURNING id, project_id, type, uri, display_name, status, active_revision_id`,
          [
            candidate.id,
            candidate.project_id,
            candidate.type,
            candidate.uri,
            candidate.display_name,
          ],
        );
        created = res.rows[0]!;
      } catch (err: unknown) {
        const pgErr = err as { code?: string };
        if (pgErr.code === '23505') {
          throw new ApiException(
            HttpStatus.CONFLICT,
            'SOURCE_EXISTS',
            'A knowledge source with this URI already exists in the project',
          );
        }
        throw err;
      }

      const envelope = {
        event_id: randomUUID(),
        event_type: 'knowledge.index',
        schema_version: 1,
        occurred_at: new Date().toISOString(),
        project_id: projectId,
        correlation_id: effectiveCorrelationId,
        causation_id: null,
        producer: 'platform-api',
        payload_ref: null,
        payload: {
          source_id: created.id,
          project_id: created.project_id,
          type: created.type,
          uri: created.uri,
          display_name: created.display_name,
          reason: 'source_created',
        },
      };

      await client.query(
        `INSERT INTO platform.outbox (event_type, project_id, correlation_id, payload)
         VALUES ($1, $2, $3, $4::jsonb)`,
        [
          'knowledge.index',
          projectId,
          effectiveCorrelationId,
          JSON.stringify(envelope),
        ],
      );

      await this.auditService.recordEvent(
        {
          workspaceId,
          projectId,
          actorId,
          actorType: 'user',
          action: 'knowledge_source.created',
          resourceType: 'knowledge_source',
          resourceId: created.id,
          metadata: { type: created.type, uri: created.uri },
        },
        client,
      );

      return {
        id: created.id,
        project_id: created.project_id,
        type: created.type,
        uri: created.uri,
        display_name: created.display_name,
        status: created.status,
        active_revision_id: created.active_revision_id ?? null,
      };
    });
  }

  async reindexSource(
    sourceId: string,
    actorId: string,
    correlationId?: string,
  ): Promise<KnowledgeSourceRecord> {
    if (!UUID_RE.test(sourceId)) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'Invalid knowledge source identifier',
      );
    }

    const accessRes = await this.db.query<{
      id: string;
      project_id: string;
      workspace_id: string;
      type: KnowledgeSourceType;
      uri: string;
      display_name: string;
      status: KnowledgeSourceStatus;
      active_revision_id: string | null;
      role: string | null;
    }>(
      `SELECT s.id, s.project_id, p.workspace_id, s.type, s.uri, s.display_name,
              s.status, s.active_revision_id, m.role
       FROM platform.knowledge_sources s
       JOIN platform.projects p ON p.id = s.project_id
       LEFT JOIN platform.memberships m
         ON m.workspace_id = p.workspace_id AND m.user_id = $2
       WHERE s.id = $1
       LIMIT 1`,
      [sourceId, actorId],
    );

    const row = accessRes.rows[0];
    if (!row) {
      throw new ApiException(
        HttpStatus.NOT_FOUND,
        'NOT_FOUND',
        'Knowledge source not found',
      );
    }
    if (!row.role) {
      throw new ApiException(
        HttpStatus.FORBIDDEN,
        'FORBIDDEN',
        'Access denied for this knowledge source',
      );
    }
    if (row.role !== 'admin') {
      throw new ApiException(
        HttpStatus.FORBIDDEN,
        'INSUFFICIENT_ROLE',
        'Insufficient role permissions for this action',
      );
    }

    const effectiveCorrelationId = correlationId?.trim() || randomUUID();

    return this.db.withTransaction(async (client) => {
      const updatedRes = await client.query<KnowledgeSourceRecord>(
        `UPDATE platform.knowledge_sources
         SET status = 'pending'
         WHERE id = $1 AND project_id = $2
         RETURNING id, project_id, type, uri, display_name, status, active_revision_id`,
        [sourceId, row.project_id],
      );
      const updated = updatedRes.rows[0]!;

      const envelope = {
        event_id: randomUUID(),
        event_type: 'knowledge.index',
        schema_version: 1,
        occurred_at: new Date().toISOString(),
        project_id: row.project_id,
        correlation_id: effectiveCorrelationId,
        causation_id: null,
        producer: 'platform-api',
        payload_ref: null,
        payload: {
          source_id: updated.id,
          project_id: updated.project_id,
          type: updated.type,
          uri: updated.uri,
          display_name: updated.display_name,
          reason: 'reindex',
        },
      };

      await client.query(
        `INSERT INTO platform.outbox (event_type, project_id, correlation_id, payload)
         VALUES ($1, $2, $3, $4::jsonb)`,
        [
          'knowledge.index',
          row.project_id,
          effectiveCorrelationId,
          JSON.stringify(envelope),
        ],
      );

      await this.auditService.recordEvent(
        {
          workspaceId: row.workspace_id,
          projectId: row.project_id,
          actorId,
          actorType: 'user',
          action: 'knowledge_source.reindex_requested',
          resourceType: 'knowledge_source',
          resourceId: updated.id,
          metadata: { uri: updated.uri },
        },
        client,
      );

      return {
        id: updated.id,
        project_id: updated.project_id,
        type: updated.type,
        uri: updated.uri,
        display_name: updated.display_name,
        status: updated.status,
        active_revision_id: updated.active_revision_id ?? null,
      };
    });
  }

  async listSources(projectId: string): Promise<KnowledgeSourceRecord[]> {
    const res = await this.db.query<KnowledgeSourceRecord>(
      `SELECT id, project_id, type, uri, display_name, status, active_revision_id
       FROM platform.knowledge_sources
       WHERE project_id = $1
       ORDER BY created_at DESC, id DESC`,
      [projectId],
    );
    return res.rows.map((row) => ({
      id: row.id,
      project_id: row.project_id,
      type: row.type,
      uri: row.uri,
      display_name: row.display_name,
      status: row.status,
      active_revision_id: row.active_revision_id ?? null,
    }));
  }

  async getSourceDetail(projectId: string, sourceId: string) {
    if (!UUID_RE.test(sourceId)) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'Invalid knowledge source identifier',
      );
    }
    const source = (await this.listSources(projectId)).find((s) => s.id === sourceId);
    if (!source) {
      throw new ApiException(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'Knowledge source not found');
    }

    const [revisions, chunks] = await Promise.all([
      this.db.query<Record<string, unknown>>(
        `SELECT id, revision, content_hash, embedding_model, embedding_dim, chunk_count,
                status, error_message, indexed_at, created_at
         FROM platform.source_revisions
         WHERE source_id = $1 AND project_id = $2
         ORDER BY created_at DESC
         LIMIT 20`,
        [sourceId, projectId],
      ),
      this.db.query<Record<string, unknown>>(
        `SELECT id, path, line_start, line_end, symbol, heading, service_slug, text
         FROM platform.chunks
         WHERE source_id = $1 AND project_id = $2 AND revision_id = $3
         ORDER BY path ASC, line_start ASC NULLS FIRST
         LIMIT 50`,
        [sourceId, projectId, source.active_revision_id],
      ),
    ]);
    return { source, revisions: revisions.rows, chunks: chunks.rows };
  }

  async searchKnowledge(
    projectId: string,
    opts: {
      q?: string;
      limit?: number;
      service_slug?: string;
      source_type?: string;
    },
  ): Promise<KnowledgeSearchResponse> {
    const queryText = typeof opts.q === 'string' ? opts.q.trim() : '';
    if (!queryText) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'Query parameter q is required',
      );
    }

    if (opts.source_type && !ALLOWED_SOURCE_TYPES.has(opts.source_type)) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'Invalid source_type filter',
      );
    }

    const limit = Math.min(Math.max(opts.limit ?? 10, 1), 50);
    const params: unknown[] = [projectId, queryText];
    const filters: string[] = [];

    if (opts.service_slug?.trim()) {
      params.push(opts.service_slug.trim());
      filters.push(`c.service_slug = $${params.length}`);
    }
    if (opts.source_type) {
      params.push(opts.source_type);
      filters.push(`c.source_type = $${params.length}`);
    }

    params.push(limit);
    const extraFilters =
      filters.length > 0 ? `AND ${filters.join(' AND ')}` : '';

    const res = await this.db.query<KnowledgeSearchItem>(
      `SELECT c.id, c.project_id, c.source_id, c.revision_id, c.service_slug,
              c.source_type, c.path, c.line_start, c.line_end, c.symbol, c.heading,
              c.text_hash, c.text,
              ts_rank_cd(c.tsv, websearch_to_tsquery('english', $2)) AS score
       FROM platform.chunks c
       JOIN platform.knowledge_sources ks
         ON ks.id = c.source_id
        AND ks.project_id = c.project_id
        AND ks.active_revision_id = c.revision_id
       WHERE c.project_id = $1
         AND ks.status = 'active'
         AND c.tsv @@ websearch_to_tsquery('english', $2)
         ${extraFilters}
       ORDER BY score DESC, c.id ASC
       LIMIT $${params.length}`,
      params,
    );

    const items = res.rows.map((row) => ({
      ...row,
      score: Number(row.score),
    }));

    return {
      items,
      query: queryText,
      total: items.length,
    };
  }
}
