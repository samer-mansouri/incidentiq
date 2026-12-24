import { Global, Module } from '@nestjs/common';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { JwtAuthGuard } from './jwt-auth.guard';
import { ProjectRbacGuard } from './project-rbac.guard';
import { RateLimiterService } from './rate-limiter.service';

@Global()
@Module({
  controllers: [AuthController],
  providers: [AuthService, RateLimiterService, JwtAuthGuard, ProjectRbacGuard],
  exports: [AuthService, RateLimiterService, JwtAuthGuard, ProjectRbacGuard],
})
export class AuthModule {}
