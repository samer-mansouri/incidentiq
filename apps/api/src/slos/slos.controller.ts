import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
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
import { SlosService } from './slos.service';

@Controller('api/v1/projects/:id')
@UseGuards(JwtAuthGuard, ProjectRbacGuard)
@ProjectScope('project')
export class SlosController {
  constructor(private readonly slosService: SlosService) {}

  @Get('slos')
  async listSlos(@Param('id') projectId: string) {
    return this.slosService.listSlos(projectId);
  }

  @Get('slos/report')
  async getReport(@Param('id') projectId: string) {
    return this.slosService.getReport(projectId);
  }

  @Post('slos')
  @Roles('admin', 'incident_lead')
  @HttpCode(HttpStatus.CREATED)
  async createSlo(
    @Param('id') projectId: string,
    @Req() req: AuthenticatedRequest,
    @Body()
    body: {
      service_slug?: unknown;
      name?: unknown;
      indicator?: unknown;
      objective?: unknown;
      latency_threshold_ms?: unknown;
      window_hours?: unknown;
    },
  ) {
    return this.slosService.createSlo(
      projectId,
      req.projectContext!.workspaceId,
      req.user!.id,
      body ?? {},
    );
  }

  @Delete('slos/:sloId')
  @Roles('admin', 'incident_lead')
  async deleteSlo(
    @Param('id') projectId: string,
    @Param('sloId') sloId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.slosService.deleteSlo(
      projectId,
      req.projectContext!.workspaceId,
      req.user!.id,
      sloId,
    );
  }

  @Get('reliability')
  async getReliabilitySummary(
    @Param('id') projectId: string,
    @Query('range') range?: string,
  ) {
    return this.slosService.getReliabilitySummary(projectId, range);
  }
}
