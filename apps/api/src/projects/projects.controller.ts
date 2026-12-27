import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { type AuthenticatedRequest, JwtAuthGuard } from '../auth/jwt-auth.guard';
import { ProjectRbacGuard } from '../auth/project-rbac.guard';
import { ProjectScope, Roles } from '../auth/roles.decorator';
import { ProjectsService } from './projects.service';

@Controller('api/v1/projects')
@UseGuards(JwtAuthGuard)
export class ProjectsController {
  constructor(private readonly projectsService: ProjectsService) {}

  @Get()
  async listProjects(@Req() req: AuthenticatedRequest) {
    const items = await this.projectsService.listProjectsForUser(req.user!.id);
    return { items };
  }

  /** The role check is in the service: there is no project yet to take a role from. */
  @Post()
  async createProject(
    @Req() req: AuthenticatedRequest,
    @Body() body: { name?: unknown; slug?: unknown; environment?: unknown; workspace_id?: unknown },
  ) {
    return this.projectsService.createProject(req.user!.id, body ?? {});
  }

  @Get(':id/services')
  @UseGuards(ProjectRbacGuard)
  @ProjectScope('project')
  async listServices(@Param('id') projectId: string) {
    const items = await this.projectsService.listServices(projectId);
    return { items };
  }

  @Post(':id/services')
  @UseGuards(ProjectRbacGuard)
  @ProjectScope('project')
  @Roles('admin')
  async createService(
    @Param('id') projectId: string,
    @Req() req: AuthenticatedRequest,
    @Body()
    body: {
      slug?: unknown;
      display_name?: unknown;
      environment?: unknown;
      repository_mapping?: unknown;
      dependencies?: unknown;
    },
  ) {
    return this.projectsService.createService(
      projectId,
      req.projectContext!.workspaceId,
      req.user!.id,
      body ?? {},
    );
  }

  @Get(':id/ingestion-keys')
  @UseGuards(ProjectRbacGuard)
  @ProjectScope('project')
  async listIngestionKeys(@Param('id') projectId: string) {
    const items = await this.projectsService.listIngestionKeys(projectId);
    return { items };
  }

  @Post(':id/ingestion-keys')
  @UseGuards(ProjectRbacGuard)
  @ProjectScope('project')
  @Roles('admin')
  async createIngestionKey(
    @Param('id') projectId: string,
    @Req() req: AuthenticatedRequest,
    @Body() body: { name?: unknown; scopes?: unknown; expires_at?: unknown },
  ) {
    return this.projectsService.createIngestionKey(
      projectId,
      req.projectContext!.workspaceId,
      req.user!.id,
      body ?? {},
    );
  }

  @Delete(':id/ingestion-keys/:keyId')
  @UseGuards(ProjectRbacGuard)
  @ProjectScope('project')
  @Roles('admin')
  @HttpCode(HttpStatus.OK)
  async revokeIngestionKey(
    @Param('id') projectId: string,
    @Param('keyId') keyId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.projectsService.revokeIngestionKey(
      projectId,
      req.projectContext!.workspaceId,
      req.user!.id,
      keyId,
    );
  }
}
