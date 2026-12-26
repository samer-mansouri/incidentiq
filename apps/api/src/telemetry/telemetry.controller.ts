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
import { ApiException } from '../common/api-exception';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { ProjectRbacGuard } from '../auth/project-rbac.guard';
import { ProjectScope } from '../auth/roles.decorator';
import {
  type IngestionAuthenticatedRequest,
  IngestionKeyGuard,
} from './ingestion-key.guard';
import { SpansService } from './spans.service';
import { TelemetryService } from './telemetry.service';

@Controller('api/v1')
export class TelemetryController {
  constructor(
    private readonly telemetryService: TelemetryService,
    private readonly spansService: SpansService,
  ) {}

  @Post('telemetry/logs')
  @UseGuards(IngestionKeyGuard)
  @HttpCode(HttpStatus.ACCEPTED)
  async ingestLogs(
    @Req() req: IngestionAuthenticatedRequest,
    @Body() body: unknown,
    @Headers('content-length') contentLengthHeader?: string,
  ) {
    const declaredBytes = contentLengthHeader
      ? Number.parseInt(contentLengthHeader, 10)
      : undefined;
    return this.telemetryService.ingestBatch(
      req.ingestionContext!.projectId,
      req.ingestionContext!.keyId,
      body,
      Number.isFinite(declaredBytes) ? declaredBytes : undefined,
    );
  }

  @Post('telemetry/spans')
  @UseGuards(IngestionKeyGuard)
  @HttpCode(HttpStatus.ACCEPTED)
  async ingestSpans(@Req() req: IngestionAuthenticatedRequest, @Body() body: unknown) {
    return this.spansService.ingest(req.ingestionContext!.projectId, body);
  }

  @Get('projects/:id/traces')
  @UseGuards(JwtAuthGuard, ProjectRbacGuard)
  @ProjectScope('project')
  async searchTraces(
    @Param('id') projectId: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('service') service?: string,
    @Query('outcome') outcome?: string,
    @Query('min_duration_ms') minDuration?: string,
    @Query('limit') limit?: string,
  ) {
    const end = to ? Date.parse(to) : Date.now();
    const start = from ? Date.parse(from) : end - 3_600_000;
    if (!Number.isFinite(start) || !Number.isFinite(end)) {
      throw new ApiException(HttpStatus.BAD_REQUEST, 'VALIDATION_ERROR', 'from and to must be ISO dates');
    }
    return this.spansService.searchTraces(projectId, {
      from: new Date(start).toISOString(),
      to: new Date(end).toISOString(),
      service: service || undefined,
      errorsOnly: outcome === 'error',
      minDurationMs: Number(minDuration) || 0,
      limit: Number(limit) || 25,
    });
  }

  @Get('projects/:id/traces/:traceId/spans')
  @UseGuards(JwtAuthGuard, ProjectRbacGuard)
  @ProjectScope('project')
  async getTraceSpans(@Param('id') projectId: string, @Param('traceId') traceId: string) {
    return this.spansService.getTrace(projectId, traceId);
  }

  @Get('projects/:id/logs')
  @UseGuards(JwtAuthGuard, ProjectRbacGuard)
  @ProjectScope('project')
  async searchLogs(
    @Param('id') projectId: string,
    @Query('environment') environment?: string,
    @Query('service') service?: string,
    @Query('severity') severity?: string,
    @Query('from') from?: string,
    @Query('start_time') startTime?: string,
    @Query('to') to?: string,
    @Query('end_time') endTime?: string,
    @Query('q') q?: string,
    @Query('search') search?: string,
    @Query('trace_id') traceId?: string,
    @Query('limit') limitRaw?: string,
    @Query('cursor') cursor?: string,
  ) {
    const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 50;
    return this.telemetryService.searchLogs(projectId, {
      environment,
      service,
      severity,
      from: from ?? startTime,
      to: to ?? endTime,
      q: q ?? search,
      traceId,
      limit: Number.isFinite(limit) ? limit : 50,
      cursor,
    });
  }

  @Get('projects/:id/traces/:traceId')
  @UseGuards(JwtAuthGuard, ProjectRbacGuard)
  @ProjectScope('project')
  async getTrace(
    @Param('id') projectId: string,
    @Param('traceId') traceId: string,
  ) {
    return this.telemetryService.getTrace(projectId, traceId);
  }
}
