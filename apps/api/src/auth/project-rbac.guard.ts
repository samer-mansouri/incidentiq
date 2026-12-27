import {
  CanActivate,
  ExecutionContext,
  HttpStatus,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ApiException } from '../common/api-exception';
import { DatabaseService } from '../database/database.service';
import { assertWritable } from './read-only-project';
import type { AuthenticatedRequest } from './jwt-auth.guard';
import {
  PlatformRole,
  PROJECT_SCOPE_KEY,
  ProjectScopeMode,
  ROLES_KEY,
} from './roles.decorator';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface MembershipRow {
  project_id: string;
  workspace_id: string;
  role: PlatformRole;
}

@Injectable()
export class ProjectRbacGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly db: DatabaseService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const user = req.user;
    if (!user) {
      throw new ApiException(
        HttpStatus.UNAUTHORIZED,
        'UNAUTHORIZED',
        'Authentication required',
      );
    }

    const scopeMode =
      this.reflector.getAllAndOverride<ProjectScopeMode>(PROJECT_SCOPE_KEY, [
        context.getHandler(),
        context.getClass(),
      ]) ?? 'project';

    const rawId = req.params?.id;
    const resourceId = Array.isArray(rawId) ? rawId[0] : rawId;
    if (!resourceId || !UUID_RE.test(resourceId)) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'Invalid resource identifier',
      );
    }

    let result;
    if (scopeMode === 'incident') {
      result = await this.db.query<MembershipRow>(
        `SELECT i.project_id, p.workspace_id, m.role
         FROM platform.incidents i
         JOIN platform.projects p ON p.id = i.project_id
         JOIN platform.memberships m ON m.workspace_id = p.workspace_id
         WHERE i.id = $1 AND m.user_id = $2
         LIMIT 1`,
        [resourceId, user.id],
      );
    } else {
      result = await this.db.query<MembershipRow>(
        `SELECT p.id AS project_id, p.workspace_id, m.role
         FROM platform.projects p
         JOIN platform.memberships m ON m.workspace_id = p.workspace_id
         WHERE p.id = $1 AND m.user_id = $2
         LIMIT 1`,
        [resourceId, user.id],
      );
    }

    const membership = result.rows[0];
    if (!membership) {
      throw new ApiException(
        HttpStatus.FORBIDDEN,
        'FORBIDDEN',
        'Access denied for this project resource',
      );
    }

    const requiredRoles = this.reflector.getAllAndOverride<PlatformRole[]>(
      ROLES_KEY,
      [context.getHandler(), context.getClass()],
    );

    if (
      requiredRoles &&
      requiredRoles.length > 0 &&
      !requiredRoles.includes(membership.role)
    ) {
      throw new ApiException(
        HttpStatus.FORBIDDEN,
        'INSUFFICIENT_ROLE',
        'Insufficient role permissions for this action',
      );
    }

    await assertWritable(this.db, req.method, membership.project_id);

    req.projectContext = {
      projectId: membership.project_id,
      workspaceId: membership.workspace_id,
      role: membership.role,
    };

    return true;
  }
}
