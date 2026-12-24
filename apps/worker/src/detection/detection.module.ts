import { Module } from '@nestjs/common';
import { DetectionRepository } from './detection.repository';
import { DetectionService } from './detection.service';
import { InvestigationHandler } from './investigation.handler';

@Module({
  providers: [DetectionRepository, DetectionService, InvestigationHandler],
  exports: [DetectionRepository, DetectionService, InvestigationHandler],
})
export class DetectionModule {}
