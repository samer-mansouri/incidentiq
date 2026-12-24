import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { InternalJwtGuard } from './internal-jwt.guard';
import { InternalService } from './internal.service';

@Controller('internal/v1')
@UseGuards(InternalJwtGuard)
export class InternalController {
  constructor(private readonly internalService: InternalService) {}

  @Get('investigations/:id/context')
  async getInvestigationContext(@Param('id') investigationId: string) {
    return this.internalService.getInvestigationContext(investigationId);
  }

  @Get('projects/:id/chunks/search')
  async searchProjectChunks(
    @Param('id') projectId: string,
    @Query('q') q?: string,
    @Query('limit') limitRaw?: string,
    @Query('service_slug') serviceSlug?: string,
    @Query('source_type') sourceType?: string,
    @Query('revision_ids') revisionIdsRaw?: string,
  ) {
    const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 10;
    const revisionIds = revisionIdsRaw
      ? revisionIdsRaw
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;

    return this.internalService.searchProjectChunks(projectId, {
      q,
      limit: Number.isFinite(limit) ? limit : 10,
      service_slug: serviceSlug,
      source_type: sourceType,
      revision_ids: revisionIds,
    });
  }
}
