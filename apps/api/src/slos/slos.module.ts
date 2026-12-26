import { Module } from '@nestjs/common';
import { SlosController } from './slos.controller';
import { SlosService } from './slos.service';

@Module({
  controllers: [SlosController],
  providers: [SlosService],
  exports: [SlosService],
})
export class SlosModule {}
