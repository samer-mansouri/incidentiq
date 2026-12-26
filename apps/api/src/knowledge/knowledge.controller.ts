import {
  Body,
  Controller,
  Get,
  Headers,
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
import { KnowledgeService } from './knowledge.service';

@Controller('api/v1')
@UseGuards(JwtAuthGuard)
export class KnowledgeController {
  constructor(private readonly knowledgeService: KnowledgeService) {}

  @Post('projects/:id/sources')
  @UseGuards(ProjectRbacGuard)
  @ProjectScope('project')
  @Roles('admin')
  @HttpCode(HttpStatus.ACCEPTED)
  async createSource(
    @Param('id') projectId: string,
    @Req() req: AuthenticatedRequest,
    @Body() body: Record<string, unknown>,
    @Headers('x-correlation-id') correlationId?: string,
  ) {
    return this.knowledgeService.createSource(
      projectId,
      req.projectContext!.workspaceId,
      req.user!.id,
      body ?? {},
      correlationId,
    );
  }

  @Post('sources/:id/reindex')
  @HttpCode(HttpStatus.ACCEPTED)
  async reindexSource(
    @Param('id') sourceId: string,
    @Req() req: AuthenticatedRequest,
    @Headers('x-correlation-id') correlationId?: string,
  ) {
    return this.knowledgeService.reindexSource(
      sourceId,
      req.user!.id,
      correlationId,
    );
  }

  @Get('projects/:id/sources')
  @UseGuards(ProjectRbacGuard)
  @ProjectScope('project')
  async listSources(@Param('id') projectId: string) {
    const items = await this.knowledgeService.listSources(projectId);
    return { items };
  }

  @Get('projects/:id/sources/:sourceId')
  @UseGuards(ProjectRbacGuard)
  @ProjectScope('project')
  async getSource(
    @Param('id') projectId: string,
    @Param('sourceId') sourceId: string,
  ) {
    return this.knowledgeService.getSourceDetail(projectId, sourceId);
  }

  @Get('projects/:id/knowledge/search')
  @UseGuards(ProjectRbacGuard)
  @ProjectScope('project')
  async searchKnowledge(
    @Param('id') projectId: string,
    @Query('q') q?: string,
    @Query('limit') limitRaw?: string,
    @Query('service_slug') serviceSlug?: string,
    @Query('source_type') sourceType?: string,
  ) {
    const limit = limitRaw ? Number.parseInt(limitRaw, 10) : undefined;
    return this.knowledgeService.searchKnowledge(projectId, {
      q,
      limit: limit !== undefined && Number.isFinite(limit) ? limit : undefined,
      service_slug: serviceSlug,
      source_type: sourceType,
    });
  }
}
