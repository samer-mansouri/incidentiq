import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  type AuthenticatedRequest,
  JwtAuthGuard,
} from '../auth/jwt-auth.guard';
import { ProjectRbacGuard } from '../auth/project-rbac.guard';
import { ProjectScope, Roles } from '../auth/roles.decorator';
import { MemoryService } from './memory.service';

@Controller('api/v1')
@UseGuards(JwtAuthGuard, ProjectRbacGuard)
export class MemoryController {
  constructor(private readonly memoryService: MemoryService) {}

  @Post('incidents/:id/memory')
  @ProjectScope('incident')
  @Roles('admin', 'incident_lead')
  @HttpCode(HttpStatus.CREATED)
  async recordMemory(
    @Param('id') incidentId: string,
    @Req() req: AuthenticatedRequest,
    @Body() body: { resolution?: unknown } | undefined,
  ) {
    return this.memoryService.recordMemory(
      incidentId,
      req.projectContext!.projectId,
      req.projectContext!.workspaceId,
      req.user!.id,
      body ?? {},
    );
  }

  @Get('projects/:id/memory')
  @ProjectScope('project')
  async listMemory(
    @Param('id') projectId: string,
    @Query('trust') trust?: string,
    @Query('service') service?: string,
    @Query('limit') limitRaw?: string,
  ) {
    const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 50;
    return this.memoryService.listMemory(projectId, {
      trust,
      service,
      limit: Number.isFinite(limit) ? limit : 50,
    });
  }

  @Patch('projects/:id/memory/:memoryId')
  @ProjectScope('project')
  @Roles('admin', 'incident_lead')
  async updateMemoryTrust(
    @Param('id') projectId: string,
    @Param('memoryId') memoryId: string,
    @Req() req: AuthenticatedRequest,
    @Body() body: { trust?: unknown; reason?: unknown } | undefined,
  ) {
    return this.memoryService.updateMemoryTrust(
      projectId,
      req.projectContext!.workspaceId,
      req.user!.id,
      memoryId,
      body ?? {},
    );
  }
}
