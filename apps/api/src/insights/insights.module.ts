import { Controller, Get, Module, Param, Query, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { ProjectRbacGuard } from '../auth/project-rbac.guard';
import { ProjectScope } from '../auth/roles.decorator';
import { InsightsService } from './insights.service';

@Controller('api/v1/projects/:id/insights')
@UseGuards(JwtAuthGuard, ProjectRbacGuard)
@ProjectScope('project')
export class InsightsController {
  constructor(private readonly insightsService: InsightsService) {}

  @Get()
  async getInsights(@Param('id') projectId: string, @Query('range') range?: string) {
    return this.insightsService.getInsights(projectId, range);
  }
}

@Module({
  controllers: [InsightsController],
  providers: [InsightsService],
})
export class InsightsModule {}
