import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Module,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { type AuthenticatedRequest, JwtAuthGuard } from '../auth/jwt-auth.guard';
import { ProjectRbacGuard } from '../auth/project-rbac.guard';
import { ProjectScope, Roles } from '../auth/roles.decorator';
import { type SimulationContext, SimulationService } from './simulation.service';

function contextOf(req: AuthenticatedRequest): SimulationContext {
  return {
    projectId: req.projectContext!.projectId,
    workspaceId: req.projectContext!.workspaceId,
    actorId: req.user!.id,
  };
}

@Controller('api/v1/projects/:id/simulation/runs')
@UseGuards(JwtAuthGuard, ProjectRbacGuard)
@ProjectScope('project')
@Roles('admin')
export class SimulationController {
  constructor(private readonly simulationService: SimulationService) {}

  @Post()
  async start(@Req() req: AuthenticatedRequest, @Body() body: Record<string, unknown>) {
    return this.simulationService.startRun(contextOf(req), body ?? {});
  }

  @Get(':runId')
  async get(@Req() req: AuthenticatedRequest, @Param('runId') runId: string) {
    return this.simulationService.getRun(contextOf(req), runId);
  }

  @Post(':runId/faults')
  async inject(
    @Req() req: AuthenticatedRequest,
    @Param('runId') runId: string,
    @Body() body: unknown,
  ) {
    return this.simulationService.injectFault(contextOf(req), runId, body);
  }

  @Delete(':runId/faults/:faultId')
  async clear(
    @Req() req: AuthenticatedRequest,
    @Param('runId') runId: string,
    @Param('faultId') faultId: string,
  ) {
    return this.simulationService.clearFault(contextOf(req), runId, faultId);
  }

  @Post(':runId/stop')
  @HttpCode(HttpStatus.OK)
  async stop(@Req() req: AuthenticatedRequest, @Param('runId') runId: string) {
    return this.simulationService.stopRun(contextOf(req), runId);
  }
}

@Module({
  controllers: [SimulationController],
  providers: [SimulationService],
})
export class SimulationModule {}
