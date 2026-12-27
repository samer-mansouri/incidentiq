import { HttpStatus, Injectable } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { AuditService } from '../audit/audit.service';
import { ApiException } from '../common/api-exception';
import { DatabaseService } from '../database/database.service';

export interface ProjectSummary {
  id: string;
  workspace_id: string;
  name: string;
  slug: string;
  environment: string;
  settings_version: number;
  role: string;
  created_at: string;
}

export interface ServiceRecord {
  id: string;
  project_id: string;
  slug: string;
  display_name: string;
  environment: string;
  repository_mapping: string | null;
  dependencies: string[];
  created_at: string;
}

export interface IngestionKeyRecord {
  id: string;
  project_id: string;
  name: string;
  key_prefix: string;
  scopes: string[];
  expires_at: string | null;
  revoked_at: string | null;
  created_by: string | null;
  created_at: string;
}

const PROJECT_ENVIRONMENTS = ['simulation', 'staging', 'development', 'test'];
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Injectable()
export class ProjectsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly auditService: AuditService,
  ) {}

  async listProjectsForUser(userId: string): Promise<ProjectSummary[]> {
    const res = await this.db.query<ProjectSummary>(
      `SELECT p.id, p.workspace_id, p.name, p.slug, p.environment, p.settings_version, m.role, p.created_at
       FROM platform.projects p
       JOIN platform.memberships m ON m.workspace_id = p.workspace_id
       WHERE m.user_id = $1
       ORDER BY p.created_at ASC, p.id ASC`,
      [userId],
    );
    return res.rows.map((row) => ({
      ...row,
      created_at: new Date(row.created_at).toISOString(),
    }));
  }

  /** Creates a project in a workspace the caller administers. */
  async createProject(
    userId: string,
    body: { name?: unknown; slug?: unknown; environment?: unknown; workspace_id?: unknown },
  ): Promise<ProjectSummary> {
    const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
    const name = text(body.name);
    const slug = text(body.slug);
    const environment = text(body.environment);
    if (
      !name ||
      name.length > 120 ||
      !/^[a-z0-9][a-z0-9-]{0,62}$/.test(slug) ||
      !PROJECT_ENVIRONMENTS.includes(environment) ||
      (body.workspace_id !== undefined && !UUID_RE.test(text(body.workspace_id)))
    ) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        `name, slug (lowercase letters, numbers, hyphens) and environment (${PROJECT_ENVIRONMENTS.join(', ')}) are required`,
      );
    }
    return this.db.withTransaction(async (client) => {
      const allowed = await client.query<{ workspace_id: string }>(
        `SELECT workspace_id FROM platform.memberships
         WHERE user_id = $1 AND role = 'admin' AND ($2::uuid IS NULL OR workspace_id = $2::uuid)
         ORDER BY created_at LIMIT 2`,
        [userId, body.workspace_id === undefined ? null : text(body.workspace_id)],
      );
      if (allowed.rows.length === 0) {
        throw new ApiException(HttpStatus.FORBIDDEN, 'FORBIDDEN', 'Only a workspace admin can create a project');
      }
      if (allowed.rows.length > 1) {
        throw new ApiException(HttpStatus.BAD_REQUEST, 'VALIDATION_ERROR', 'workspace_id is required because you administer several workspaces');
      }
      const workspaceId = allowed.rows[0]!.workspace_id;
      const res = await client.query<ProjectSummary>(
        `INSERT INTO platform.projects (workspace_id, name, slug, environment) VALUES ($1, $2, $3, $4)
         ON CONFLICT (workspace_id, slug) DO NOTHING
         RETURNING id, workspace_id, name, slug, environment, settings_version, 'admin' AS role, created_at`,
        [workspaceId, name, slug, environment],
      );
      const created = res.rows[0];
      if (!created) {
        throw new ApiException(HttpStatus.CONFLICT, 'PROJECT_EXISTS', 'A project with this slug already exists in the workspace');
      }
      await this.auditService.recordEvent(
        { workspaceId, projectId: created.id, actorId: userId, actorType: 'user', action: 'project.created', resourceType: 'project', resourceId: created.id, metadata: { slug, environment } },
        client,
      );
      return { ...created, created_at: new Date(created.created_at).toISOString() };
    });
  }

  async listServices(projectId: string): Promise<ServiceRecord[]> {
    const res = await this.db.query<ServiceRecord>(
      `SELECT id, project_id, slug, display_name, environment, repository_mapping, dependencies, created_at
       FROM platform.services
       WHERE project_id = $1
       ORDER BY slug ASC, environment ASC`,
      [projectId],
    );
    return res.rows.map((row) => ({
      ...row,
      created_at: new Date(row.created_at).toISOString(),
    }));
  }

  async createService(
    projectId: string,
    workspaceId: string,
    actorId: string,
    body: {
      slug?: unknown;
      display_name?: unknown;
      environment?: unknown;
      repository_mapping?: unknown;
      dependencies?: unknown;
    },
  ): Promise<ServiceRecord> {
    if (
      typeof body.slug !== 'string' ||
      !body.slug.trim() ||
      typeof body.display_name !== 'string' ||
      !body.display_name.trim() ||
      typeof body.environment !== 'string' ||
      !body.environment.trim()
    ) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'slug, display_name, and environment are required',
      );
    }

    const slug = body.slug.trim();
    const displayName = body.display_name.trim();
    const environment = body.environment.trim();
    const repoMapping =
      typeof body.repository_mapping === 'string' &&
      body.repository_mapping.trim()
        ? body.repository_mapping.trim()
        : null;
    const dependencies = Array.isArray(body.dependencies)
      ? body.dependencies.filter((d): d is string => typeof d === 'string')
      : [];

    return this.db.withTransaction(async (client) => {
      try {
        const res = await client.query<ServiceRecord>(
          `INSERT INTO platform.services (project_id, slug, display_name, environment, repository_mapping, dependencies)
           VALUES ($1, $2, $3, $4, $5, $6)
           RETURNING id, project_id, slug, display_name, environment, repository_mapping, dependencies, created_at`,
          [
            projectId,
            slug,
            displayName,
            environment,
            repoMapping,
            dependencies,
          ],
        );
        const created = res.rows[0]!;
        await this.auditService.recordEvent(
          {
            workspaceId,
            projectId,
            actorId,
            actorType: 'user',
            action: 'service.created',
            resourceType: 'service',
            resourceId: created.id,
            metadata: { slug, environment },
          },
          client,
        );
        return {
          ...created,
          created_at: new Date(created.created_at).toISOString(),
        };
      } catch (err: unknown) {
        const pgErr = err as { code?: string };
        if (pgErr.code === '23505') {
          throw new ApiException(
            HttpStatus.CONFLICT,
            'SERVICE_EXISTS',
            'A service with this slug and environment already exists in the project',
          );
        }
        throw err;
      }
    });
  }

  async listIngestionKeys(projectId: string): Promise<IngestionKeyRecord[]> {
    const res = await this.db.query<IngestionKeyRecord>(
      `SELECT id, project_id, name, key_prefix, scopes, expires_at, revoked_at, created_by, created_at
       FROM platform.ingestion_keys
       WHERE project_id = $1
       ORDER BY created_at DESC`,
      [projectId],
    );
    return res.rows.map((row) => ({
      id: row.id,
      project_id: row.project_id,
      name: row.name,
      key_prefix: row.key_prefix,
      scopes: row.scopes,
      expires_at: row.expires_at ? new Date(row.expires_at).toISOString() : null,
      revoked_at: row.revoked_at ? new Date(row.revoked_at).toISOString() : null,
      created_by: row.created_by,
      created_at: new Date(row.created_at).toISOString(),
    }));
  }

  async createIngestionKey(
    projectId: string,
    workspaceId: string,
    actorId: string,
    body: { name?: unknown; scopes?: unknown; expires_at?: unknown },
  ): Promise<IngestionKeyRecord & { key: string }> {
    if (typeof body.name !== 'string' || !body.name.trim()) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'Ingestion key name is required',
      );
    }

    const name = body.name.trim();
    const scopes =
      Array.isArray(body.scopes) && body.scopes.length > 0
        ? body.scopes.filter((s): s is string => typeof s === 'string')
        : ['telemetry:write'];

    let expiresAt: string | null = null;
    if (typeof body.expires_at === 'string' && body.expires_at.trim()) {
      const parsed = new Date(body.expires_at);
      if (Number.isNaN(parsed.getTime())) {
        throw new ApiException(
          HttpStatus.BAD_REQUEST,
          'VALIDATION_ERROR',
          'Invalid expires_at timestamp',
        );
      }
      expiresAt = parsed.toISOString();
    }

    const rawSecret = `iqk_${randomBytes(24).toString('base64url')}`;
    const keyPrefix = rawSecret.slice(0, 12);
    const keyHash = createHash('sha256').update(rawSecret).digest('hex');

    return this.db.withTransaction(async (client) => {
      const res = await client.query<IngestionKeyRecord>(
        `INSERT INTO platform.ingestion_keys
           (project_id, name, key_prefix, key_hash, scopes, expires_at, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id, project_id, name, key_prefix, scopes, expires_at, revoked_at, created_by, created_at`,
        [projectId, name, keyPrefix, keyHash, scopes, expiresAt, actorId],
      );
      const created = res.rows[0]!;

      await this.auditService.recordEvent(
        {
          workspaceId,
          projectId,
          actorId,
          actorType: 'user',
          action: 'ingestion_key.created',
          resourceType: 'ingestion_key',
          resourceId: created.id,
          metadata: { name, key_prefix: keyPrefix },
        },
        client,
      );

      return {
        id: created.id,
        project_id: created.project_id,
        name: created.name,
        key_prefix: created.key_prefix,
        scopes: created.scopes,
        expires_at: created.expires_at
          ? new Date(created.expires_at).toISOString()
          : null,
        revoked_at: null,
        created_by: created.created_by,
        created_at: new Date(created.created_at).toISOString(),
        key: rawSecret,
      };
    });
  }

  async revokeIngestionKey(
    projectId: string,
    workspaceId: string,
    actorId: string,
    keyId: string,
  ): Promise<{ id: string; revoked_at: string }> {
    if (!UUID_RE.test(keyId)) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'Invalid ingestion key identifier',
      );
    }

    return this.db.withTransaction(async (client) => {
      const res = await client.query<{ id: string; revoked_at: string }>(
        `UPDATE platform.ingestion_keys
         SET revoked_at = now()
         WHERE id = $1 AND project_id = $2 AND revoked_at IS NULL
         RETURNING id, revoked_at`,
        [keyId, projectId],
      );
      const revoked = res.rows[0];
      if (!revoked) {
        throw new ApiException(
          HttpStatus.NOT_FOUND,
          'NOT_FOUND',
          'Ingestion key not found or already revoked',
        );
      }

      await this.auditService.recordEvent(
        {
          workspaceId,
          projectId,
          actorId,
          actorType: 'user',
          action: 'ingestion_key.revoked',
          resourceType: 'ingestion_key',
          resourceId: keyId,
        },
        client,
      );

      return {
        id: revoked.id,
        revoked_at: new Date(revoked.revoked_at).toISOString(),
      };
    });
  }
}
