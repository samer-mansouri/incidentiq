import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import {
  type AuthenticatedRequest,
  JwtAuthGuard,
} from '../auth/jwt-auth.guard';
import { ProjectRbacGuard } from '../auth/project-rbac.guard';
import { ProjectScope, Roles } from '../auth/roles.decorator';
import { ApiException } from '../common/api-exception';
import {
  type PostmortemExportFormat,
  PostmortemsService,
} from './postmortems.service';

@Controller('api/v1/incidents/:id/postmortems')
@UseGuards(JwtAuthGuard, ProjectRbacGuard)
@ProjectScope('incident')
export class PostmortemsController {
  constructor(private readonly postmortemsService: PostmortemsService) {}

  @Post()
  @Roles('admin', 'incident_lead')
  @HttpCode(HttpStatus.CREATED)
  async generateDraft(
    @Param('id') incidentId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.postmortemsService.generateDraft(
      incidentId,
      req.projectContext!.projectId,
      req.projectContext!.workspaceId,
      req.user!.id,
    );
  }

  @Put()
  @Roles('admin', 'incident_lead')
  async saveEdited(
    @Param('id') incidentId: string,
    @Req() req: AuthenticatedRequest,
    @Body() body: unknown,
  ) {
    return this.postmortemsService.saveEdited(
      incidentId,
      req.projectContext!.projectId,
      req.projectContext!.workspaceId,
      req.user!.id,
      body,
    );
  }

  @Get()
  async listPostmortems(
    @Param('id') incidentId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.postmortemsService.listPostmortems(
      incidentId,
      req.projectContext!.projectId,
    );
  }

  @Get(':version/export')
  async exportPostmortem(
    @Param('id') incidentId: string,
    @Param('version') version: string,
    @Query('format') formatRaw: string | undefined,
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const format = (formatRaw ?? 'json').toLowerCase();
    if (format !== 'json' && format !== 'markdown') {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'format must be markdown or json',
      );
    }

    const result = await this.postmortemsService.exportPostmortem(
      incidentId,
      req.projectContext!.projectId,
      version,
      format as PostmortemExportFormat,
    );

    if (result.format === 'markdown') {
      res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
    }
    return result.data;
  }
}
