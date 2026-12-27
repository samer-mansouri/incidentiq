import {
  CanActivate,
  ExecutionContext,
  HttpStatus,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ApiException } from '../common/api-exception';
import { DatabaseService } from '../database/database.service';
import { assertWritable } from '../auth/read-only-project';
import type { AuthenticatedRequest } from '../auth/jwt-auth.guard';
import { PlatformRole, ROLES_KEY } from '../auth/roles.decorator';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface InvestigationMembershipRow {
  project_id: string;
  workspace_id: string;
  role: PlatformRole;
}

@Injectable()
export class InvestigationRbacGuard implements CanActivate {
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

    const rawId = req.params?.id;
    const investigationId = Array.isArray(rawId) ? rawId[0] : rawId;
    if (!investigationId || !UUID_RE.test(investigationId)) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'Invalid investigation identifier',
      );
    }

    const result = await this.db.query<InvestigationMembershipRow>(
      `SELECT inv.project_id, p.workspace_id, m.role
       FROM platform.investigations inv
       JOIN platform.projects p ON p.id = inv.project_id
       JOIN platform.memberships m ON m.workspace_id = p.workspace_id
       WHERE inv.id = $1 AND m.user_id = $2
       LIMIT 1`,
      [investigationId, user.id],
    );

    const membership = result.rows[0];
    if (!membership) {
      throw new ApiException(
        HttpStatus.FORBIDDEN,
        'FORBIDDEN',
        'Access denied for this investigation resource',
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
