import { Module } from '@nestjs/common';
import { InternalJwtGuard } from './internal-jwt.guard';
import { InternalController } from './internal.controller';
import { InternalService } from './internal.service';

@Module({
  controllers: [InternalController],
  providers: [InternalService, InternalJwtGuard],
  exports: [InternalService],
})
export class InternalModule {}
