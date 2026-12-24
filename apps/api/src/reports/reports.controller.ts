import {
  Controller,
  Get,
  HttpStatus,
  Param,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { type AuthenticatedRequest, JwtAuthGuard } from '../auth/jwt-auth.guard';
import { ProjectRbacGuard } from '../auth/project-rbac.guard';
import { ProjectScope } from '../auth/roles.decorator';
import { ApiException } from '../common/api-exception';
import { ReportFormat, ReportsService } from './reports.service';

@Controller('api/v1')
@UseGuards(JwtAuthGuard, ProjectRbacGuard)
export class ReportsController {
  constructor(private readonly reportsService: ReportsService) {}

  @Get('incidents/:id/report')
  @ProjectScope('incident')
  async exportReport(
    @Param('id') incidentId: string,
    @Query('format') formatRaw: string | undefined,
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const format = (formatRaw ?? 'json').toLowerCase();
    if (format !== 'json' && format !== 'markdown') {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'format must be markdown or json',
      );
    }

    const result = await this.reportsService.generateReport(
      incidentId,
      req.projectContext!.projectId,
      format as ReportFormat,
    );

    if (result.format === 'markdown') {
      res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
    }
    return result.data;
  }
}
