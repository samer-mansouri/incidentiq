import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { AuthModule } from '../auth/auth.module';
import { DatabaseModule } from '../database/database.module';
import { IngestionKeyGuard } from './ingestion-key.guard';
import { SpansService } from './spans.service';
import { TelemetryController } from './telemetry.controller';
import { TelemetryService } from './telemetry.service';

@Module({
  imports: [DatabaseModule, AuditModule, AuthModule],
  controllers: [TelemetryController],
  providers: [TelemetryService, SpansService, IngestionKeyGuard],
  exports: [TelemetryService, SpansService],
})
export class TelemetryModule {}
