import { Controller, Get, Module, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { ProjectRbacGuard } from '../auth/project-rbac.guard';
import { ProjectScope } from '../auth/roles.decorator';
import { EvaluationsService } from './evaluations.service';

@Controller('api/v1/evaluations')
@UseGuards(JwtAuthGuard)
export class EvaluationsController {
  constructor(private readonly evaluationsService: EvaluationsService) {}

  @Get()
  async list() {
    return this.evaluationsService.list();
  }
}

@Controller('api/v1/projects/:id/evaluations')
@UseGuards(JwtAuthGuard, ProjectRbacGuard)
@ProjectScope('project')
export class EvaluationComparisonsController {
  constructor(private readonly evaluationsService: EvaluationsService) {}

  @Get('comparisons')
  async comparisons() {
    return this.evaluationsService.comparisons();
  }
}

@Module({
  controllers: [EvaluationsController, EvaluationComparisonsController],
  providers: [EvaluationsService],
})
export class EvaluationsModule {}
