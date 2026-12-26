import {
  Body,
  Controller,
  Delete,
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
import { NotificationsService } from './notifications.service';

@Controller('api/v1/projects/:id')
@UseGuards(JwtAuthGuard, ProjectRbacGuard)
@ProjectScope('project')
export class NotificationsController {
  constructor(private readonly notificationsService: NotificationsService) {}

  @Get('notification-channels')
  @Roles('admin')
  async listChannels(@Param('id') projectId: string) {
    return this.notificationsService.listChannels(projectId);
  }

  @Post('notification-channels')
  @Roles('admin')
  @HttpCode(HttpStatus.CREATED)
  async createChannel(
    @Param('id') projectId: string,
    @Req() req: AuthenticatedRequest,
    @Body()
    body: {
      name?: unknown;
      url?: unknown;
      min_severity?: unknown;
      enabled?: unknown;
    },
  ) {
    return this.notificationsService.createChannel(
      projectId,
      req.projectContext!.workspaceId,
      req.user!.id,
      body ?? {},
    );
  }

  @Patch('notification-channels/:channelId')
  @Roles('admin')
  async updateChannel(
    @Param('id') projectId: string,
    @Param('channelId') channelId: string,
    @Req() req: AuthenticatedRequest,
    @Body()
    body: {
      name?: unknown;
      url?: unknown;
      min_severity?: unknown;
      enabled?: unknown;
    },
  ) {
    return this.notificationsService.updateChannel(
      projectId,
      req.projectContext!.workspaceId,
      req.user!.id,
      channelId,
      body ?? {},
    );
  }

  @Delete('notification-channels/:channelId')
  @Roles('admin')
  async deleteChannel(
    @Param('id') projectId: string,
    @Param('channelId') channelId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.notificationsService.deleteChannel(
      projectId,
      req.projectContext!.workspaceId,
      req.user!.id,
      channelId,
    );
  }

  @Get('notification-deliveries')
  async listDeliveries(
    @Param('id') projectId: string,
    @Query('limit') limitRaw?: string,
  ) {
    const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 50;
    return this.notificationsService.listDeliveries(projectId, limit);
  }
}
