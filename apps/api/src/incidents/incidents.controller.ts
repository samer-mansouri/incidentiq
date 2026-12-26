import {
  Body,
  Controller,
  Get,
  Headers,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { type AuthenticatedRequest, JwtAuthGuard } from '../auth/jwt-auth.guard';
import { ProjectRbacGuard } from '../auth/project-rbac.guard';
import { ProjectScope, Roles } from '../auth/roles.decorator';
import { IncidentsService } from './incidents.service';

@Controller('api/v1')
@UseGuards(JwtAuthGuard, ProjectRbacGuard)
export class IncidentsController {
  constructor(private readonly incidentsService: IncidentsService) {}

  @Get('projects/:id/incidents')
  @ProjectScope('project')
  async listIncidents(
    @Param('id') projectId: string,
    @Query('state') state?: string,
    @Query('severity') severity?: string,
    @Query('service') service?: string,
    @Query('search') search?: string,
    @Query('limit') limitRaw?: string,
    @Query('cursor') cursor?: string,
    @Query('from') from?: string,
    @Query('sort') sort?: string,
    @Query('order') order?: string,
  ) {
    const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 25;
    return this.incidentsService.listIncidents(projectId, {
      state,
      severity,
      service,
      search,
      from,
      sort,
      order,
      limit: Number.isFinite(limit) ? limit : 25,
      cursor,
    });
  }

  @Post('projects/:id/incidents')
  @ProjectScope('project')
  async createIncident(
    @Param('id') projectId: string,
    @Req() req: AuthenticatedRequest,
    @Body()
    body: {
      title?: unknown;
      fingerprint?: unknown;
      severity?: unknown;
      origin?: unknown;
      affected_services?: unknown;
    },
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.incidentsService.createIncident(
      projectId,
      req.projectContext!.workspaceId,
      req.user!.id,
      body ?? {},
      idempotencyKey,
    );
    res.status(result.status);
    return result.body;
  }

  @Get('incidents/:id')
  @ProjectScope('incident')
  async getIncident(
    @Param('id') incidentId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.incidentsService.getIncident(
      incidentId,
      req.projectContext!.projectId,
    );
  }

  @Patch('incidents/:id/state')
  @ProjectScope('incident')
  @Roles('admin', 'incident_lead')
  async transitionState(
    @Param('id') incidentId: string,
    @Req() req: AuthenticatedRequest,
    @Body()
    body: { state?: unknown; expected_version?: unknown; reason?: unknown },
  ) {
    return this.incidentsService.transitionState(
      incidentId,
      req.projectContext!.projectId,
      req.projectContext!.workspaceId,
      req.user!.id,
      body ?? {},
    );
  }

  @Get('incidents/:id/reviews')
  @ProjectScope('incident')
  async listReviews(
    @Param('id') incidentId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.incidentsService.listReviews(
      incidentId,
      req.projectContext!.projectId,
    );
  }

  @Post('incidents/:id/reviews')
  @ProjectScope('incident')
  @Roles('admin', 'incident_lead')
  async createReview(
    @Param('id') incidentId: string,
    @Req() req: AuthenticatedRequest,
    @Body() body: unknown,
  ) {
    return this.incidentsService.createReview(
      incidentId,
      req.projectContext!.projectId,
      req.projectContext!.workspaceId,
      req.user!.id,
      body,
    );
  }

  @Post('incidents/:id/follow-up')
  @ProjectScope('incident')
  async askFollowUp(
    @Param('id') incidentId: string,
    @Req() req: AuthenticatedRequest,
    @Body() body: { question?: unknown; investigation_id?: unknown } | undefined,
  ) {
    return this.incidentsService.askFollowUp(
      incidentId,
      req.projectContext!.projectId,
      req.projectContext!.workspaceId,
      req.user!.id,
      body ?? {},
    );
  }
}
