import { Body, Controller, Get, HttpCode, HttpStatus, Module, Param, Post, Req, UseGuards } from '@nestjs/common';
import { type AuthenticatedRequest, JwtAuthGuard } from '../auth/jwt-auth.guard';
import { ProjectRbacGuard } from '../auth/project-rbac.guard';
import { ProjectScope } from '../auth/roles.decorator';
import { ConversationsService } from './conversations.service';

@Controller('api/v1/incidents/:id/conversations')
@UseGuards(JwtAuthGuard, ProjectRbacGuard)
@ProjectScope('incident')
export class ConversationsController {
  constructor(private readonly conversations: ConversationsService) {}

  @Get()
  list(@Param('id') incidentId: string, @Req() req: AuthenticatedRequest) {
    return this.conversations.list(incidentId, req.projectContext!.projectId);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  create(@Param('id') incidentId: string, @Req() req: AuthenticatedRequest) {
    return this.conversations.create(incidentId, req.projectContext!.projectId, req.user!.id);
  }

  @Get(':conversationId/messages')
  messages(@Param('id') incidentId: string, @Param('conversationId') id: string, @Req() req: AuthenticatedRequest) {
    return this.conversations.messages(id, incidentId, req.projectContext!.projectId);
  }

  @Post(':conversationId/messages')
  @HttpCode(HttpStatus.CREATED)
  ask(
    @Param('id') incidentId: string,
    @Param('conversationId') id: string,
    @Req() req: AuthenticatedRequest,
    @Body() body: { content?: unknown } | undefined,
  ) {
    return this.conversations.ask(id, incidentId, req.projectContext!.projectId, body?.content);
  }
}

@Module({
  controllers: [ConversationsController],
  providers: [ConversationsService],
})
export class ConversationsModule {}
