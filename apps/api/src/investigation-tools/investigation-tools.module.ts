import { Body, Controller, Get, HttpCode, HttpStatus, Module, Param, Post, Req, UseGuards } from '@nestjs/common';
import { InfrastructureModule } from '../infrastructure/infrastructure.module';
import { TelemetryModule } from '../telemetry/telemetry.module';
import { InvestigationToolsService } from './investigation-tools.service';
import { type ToolRequest, ToolTokenGuard } from './tool-token.guard';

@Controller('internal/v1/sessions/:kind/:id')
@UseGuards(ToolTokenGuard)
export class InvestigationToolsController {
  constructor(private readonly tools: InvestigationToolsService) {}

  @Get('tools')
  catalog() {
    return { tools: this.tools.catalog() };
  }

  @Post('tools/:tool')
  @HttpCode(HttpStatus.OK)
  execute(
    @Req() req: ToolRequest,
    @Param('kind') kind: string,
    @Param('id') id: string,
    @Param('tool') tool: string,
    @Body() body: { args?: unknown; stage?: unknown },
  ) {
    return this.tools.execute(kind, id, req.toolClaims!.projectId, tool, body?.args, typeof body?.stage === 'string' ? body.stage : undefined);
  }

  @Post('steps')
  @HttpCode(HttpStatus.OK)
  steps(@Req() req: ToolRequest, @Param('id') id: string, @Body() body: unknown) {
    return this.tools.recordEngineSteps(id, req.toolClaims!.projectId, body);
  }
}

@Module({
  imports: [InfrastructureModule, TelemetryModule],
  controllers: [InvestigationToolsController],
  providers: [InvestigationToolsService],
  exports: [InvestigationToolsService],
})
export class InvestigationToolsModule {}
