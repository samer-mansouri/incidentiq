import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { ProjectRbacGuard } from '../auth/project-rbac.guard';
import { ProjectScope } from '../auth/roles.decorator';
import { AuditService } from './audit.service';

@Controller('api/v1/projects/:id/audit')
@UseGuards(JwtAuthGuard, ProjectRbacGuard)
@ProjectScope('project')
export class AuditController {
  constructor(private readonly auditService: AuditService) {}

  @Get()
  async listAudit(
    @Param('id') projectId: string,
    @Query('limit') limitRaw?: string,
    @Query('cursor') cursor?: string,
  ) {
    const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 50;
    return this.auditService.listProjectAudit(
      projectId,
      Number.isFinite(limit) ? limit : 50,
      cursor,
    );
  }
}
