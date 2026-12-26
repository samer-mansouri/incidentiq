import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { AuditModule } from './audit/audit.module';
import { AuthModule } from './auth/auth.module';
import { CorrelationMiddleware } from './common/correlation.middleware';
import { DatabaseModule } from './database/database.module';
import { EvaluationsModule } from './evaluations/evaluations.module';
import { HealthController } from './health/health.controller';
import { IncidentsModule } from './incidents/incidents.module';
import { InfrastructureModule } from './infrastructure/infrastructure.module';
import { InsightsModule } from './insights/insights.module';
import { InternalModule } from './internal/internal.module';
import { InvestigationToolsModule } from './investigation-tools/investigation-tools.module';
import { InvestigationsModule } from './investigations/investigations.module';
import { KnowledgeModule } from './knowledge/knowledge.module';
import { ProjectsModule } from './projects/projects.module';
import { ReportsModule } from './reports/reports.module';
import { SimulatorModule } from './simulator/simulator.module';
import { TelemetryModule } from './telemetry/telemetry.module';

@Module({
  imports: [
    DatabaseModule,
    AuditModule,
    AuthModule,
    ProjectsModule,
    IncidentsModule,
    InvestigationsModule,
    InternalModule,
    InfrastructureModule,
    InvestigationToolsModule,
    ReportsModule,
    TelemetryModule,
    KnowledgeModule,
    InsightsModule,
    EvaluationsModule,
    SimulatorModule,
  ],
  controllers: [HealthController],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(CorrelationMiddleware).forRoutes('*');
  }
}
