import { Module } from '@nestjs/common';
import { InvestigationRbacGuard } from './investigation-rbac.guard';
import { InvestigationsController } from './investigations.controller';
import { InvestigationsService } from './investigations.service';

@Module({
  controllers: [InvestigationsController],
  providers: [InvestigationsService, InvestigationRbacGuard],
  exports: [InvestigationsService],
})
export class InvestigationsModule {}
