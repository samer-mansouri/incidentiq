import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Module, Param, ParseUUIDPipe, Post, Query, Req, UseGuards } from '@nestjs/common';
import { type AuthenticatedRequest, JwtAuthGuard } from '../auth/jwt-auth.guard';
import { ProjectRbacGuard } from '../auth/project-rbac.guard';
import { ProjectScope, Roles } from '../auth/roles.decorator';
import { ApiException } from '../common/api-exception';
import { MetricsService } from '../metrics/metrics.service';
import { TopologyService } from '../topology/topology.service';
import { EventLinksService } from './event-links.service';
import { type EventFilters, InfrastructureService } from './infrastructure.service';
import { type SourceAuthenticatedRequest, SourceKeyGuard } from './source-key.guard';

const RANGE_SECONDS: Record<string, number> = { '15m': 900, '1h': 3600, '6h': 21_600, '24h': 86_400, '7d': 604_800 };

function resolveRange(range = '1h', from?: string, to?: string) {
  if (from || to) {
    const start = Date.parse(from ?? '');
    const end = to ? Date.parse(to) : Date.now();
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
      return { from: new Date(start).toISOString(), to: new Date(end).toISOString() };
    }
    throw new ApiException(HttpStatus.BAD_REQUEST, 'VALIDATION_ERROR', 'from and to must be ISO dates in order');
  }
  const seconds = Object.prototype.hasOwnProperty.call(RANGE_SECONDS, range) ? RANGE_SECONDS[range]! : 0;
  if (!seconds) {
    throw new ApiException(HttpStatus.BAD_REQUEST, 'VALIDATION_ERROR', `range must be one of ${Object.keys(RANGE_SECONDS).join(', ')}`);
  }
  const now = Date.now();
  return { from: new Date(now - seconds * 1000).toISOString(), to: new Date(now).toISOString() };
}

@Controller('api/v1/infrastructure')
@UseGuards(SourceKeyGuard)
export class InfrastructureIngestController {
  constructor(private readonly infra: InfrastructureService) {}

  @Post('events')
  @HttpCode(HttpStatus.ACCEPTED)
  events(@Req() req: SourceAuthenticatedRequest, @Body() body: unknown) {
    return this.infra.ingestEvents(req.sourceContext!, body);
  }

  @Post('deployments')
  @HttpCode(HttpStatus.ACCEPTED)
  deployment(@Req() req: SourceAuthenticatedRequest, @Body() body: unknown) {
    return this.infra.recordDeployment(req.sourceContext!, body);
  }

  @Post('heartbeat')
  @HttpCode(HttpStatus.ACCEPTED)
  heartbeat(@Req() req: SourceAuthenticatedRequest, @Body() body: Record<string, unknown>) {
    return this.infra.heartbeat(req.sourceContext!, body ?? {});
  }
}

@Controller('api/v1/projects/:id')
@UseGuards(JwtAuthGuard, ProjectRbacGuard)
@ProjectScope('project')
export class InfrastructureController {
  constructor(
    private readonly infra: InfrastructureService,
    private readonly links: EventLinksService,
    private readonly topology: TopologyService,
    private readonly metrics: MetricsService,
  ) {}

  @Get('event-sources')
  sources(@Param('id') projectId: string) {
    return this.infra.listSources(projectId);
  }

  @Post('event-sources')
  @Roles('admin')
  create(@Param('id') projectId: string, @Req() req: AuthenticatedRequest, @Body() body: Record<string, unknown>) {
    return this.infra.createSource(projectId, req.user!.id, body ?? {});
  }

  @Post('event-sources/:sourceId/rotate')
  @Roles('admin')
  rotate(@Param('id') projectId: string, @Param('sourceId', ParseUUIDPipe) sourceId: string, @Req() req: AuthenticatedRequest) {
    return this.infra.rotateKey(projectId, req.user!.id, sourceId);
  }

  @Delete('event-sources/:sourceId')
  @Roles('admin')
  revoke(@Param('id') projectId: string, @Param('sourceId', ParseUUIDPipe) sourceId: string, @Req() req: AuthenticatedRequest) {
    return this.infra.revokeSource(projectId, req.user!.id, sourceId);
  }

  @Get('infrastructure/events')
  events(@Param('id') projectId: string, @Query() query: EventFilters) {
    return this.infra.listEvents(projectId, query);
  }

  @Get('infrastructure/events/:eventId')
  event(@Param('id') projectId: string, @Param('eventId', ParseUUIDPipe) eventId: string) {
    return this.links.eventWithIncidents(projectId, eventId);
  }

  @Get('deployments')
  deployments(
    @Param('id') projectId: string,
    @Query('service') service?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.infra.listDeployments(projectId, { service, from, to });
  }

  @Get('topology')
  graph(@Param('id') projectId: string, @Query('range') range?: string, @Query('from') from?: string, @Query('to') to?: string) {
    const window = resolveRange(range, from, to);
    return this.topology.build(projectId, window.from, window.to);
  }

  @Get('metrics')
  metric(
    @Param('id') projectId: string,
    @Query('metric') metric = '',
    @Query('service') service?: string,
    @Query('range') range?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.metrics.queryRange(projectId, { metric, service: service || undefined, ...resolveRange(range, from, to) });
  }
}

@Controller('api/v1/incidents/:id/infrastructure-events')
@UseGuards(JwtAuthGuard, ProjectRbacGuard)
@ProjectScope('incident')
export class IncidentEventsController {
  constructor(private readonly links: EventLinksService) {}

  @Get()
  events(@Param('id') incidentId: string, @Req() req: AuthenticatedRequest) {
    return this.links.eventsOfIncident(req.projectContext!.projectId, incidentId);
  }
}

@Module({
  controllers: [InfrastructureIngestController, InfrastructureController, IncidentEventsController],
  providers: [InfrastructureService, EventLinksService, TopologyService, MetricsService],
  exports: [InfrastructureService, TopologyService, MetricsService],
})
export class InfrastructureModule {}
