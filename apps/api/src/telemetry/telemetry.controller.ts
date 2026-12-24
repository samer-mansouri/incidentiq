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
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { ProjectRbacGuard } from '../auth/project-rbac.guard';
import { ProjectScope } from '../auth/roles.decorator';
import {
  type IngestionAuthenticatedRequest,
  IngestionKeyGuard,
} from './ingestion-key.guard';
import { TelemetryService } from './telemetry.service';

@Controller('api/v1')
export class TelemetryController {
  constructor(private readonly telemetryService: TelemetryService) {}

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
