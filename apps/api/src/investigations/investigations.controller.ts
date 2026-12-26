import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { type AuthenticatedRequest, JwtAuthGuard } from '../auth/jwt-auth.guard';
import { ProjectRbacGuard } from '../auth/project-rbac.guard';
import { ProjectScope } from '../auth/roles.decorator';
import { InvestigationRbacGuard } from './investigation-rbac.guard';
import { InvestigationsService } from './investigations.service';

@Controller('api/v1')
export class InvestigationsController {
  constructor(private readonly investigationsService: InvestigationsService) {}

  @Post('incidents/:id/investigations')
  @UseGuards(JwtAuthGuard, ProjectRbacGuard)
  @ProjectScope('incident')
  async triggerInvestigation(
    @Param('id') incidentId: string,
    @Req() req: AuthenticatedRequest,
    @Body()
    body: { input_window?: unknown; pinned_revisions?: unknown } | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.investigationsService.triggerInvestigation(
      incidentId,
      req.projectContext!.projectId,
      req.projectContext!.workspaceId,
      req.user!.id,
      body ?? {},
      idempotencyKey,
      correlationId,
    );
    res.status(result.status);
    return result.body;
  }

  @Get('incidents/:id/investigations')
  @UseGuards(JwtAuthGuard, ProjectRbacGuard)
  @ProjectScope('incident')
  async listByIncident(
    @Param('id') incidentId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.investigationsService.listByIncident(
      incidentId,
      req.projectContext!.projectId,
    );
  }

  @Get('investigations/:id')
  @UseGuards(JwtAuthGuard, InvestigationRbacGuard)
  async getInvestigation(
    @Param('id') investigationId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.investigationsService.getInvestigation(
      investigationId,
      req.projectContext!.projectId,
    );
  }

  @Get('investigations/:id/steps')
  @UseGuards(JwtAuthGuard, InvestigationRbacGuard)
  async listSteps(
    @Param('id') investigationId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.investigationsService.listSteps(
      investigationId,
      req.projectContext!.projectId,
    );
  }

  @Post('investigations/:id/cancel')
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard, InvestigationRbacGuard)
  async cancelInvestigation(
    @Param('id') investigationId: string,
    @Req() req: AuthenticatedRequest,
    @Body() body: { reason?: string } | undefined,
  ) {
    return this.investigationsService.cancelInvestigation(
      investigationId,
      req.projectContext!.projectId,
      req.projectContext!.workspaceId,
      req.user!.id,
      body?.reason,
    );
  }

  @Get('investigations/:id/evidence/:evidenceId')
  @UseGuards(JwtAuthGuard, InvestigationRbacGuard)
  async getEvidenceItem(
    @Param('id') investigationId: string,
    @Param('evidenceId') evidenceId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.investigationsService.getEvidenceItem(
      investigationId,
      evidenceId,
      req.projectContext!.projectId,
    );
  }
}
