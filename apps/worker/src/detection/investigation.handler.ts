import { Injectable } from '@nestjs/common';
import * as jwt from 'jsonwebtoken';
import {
  executeAiEngineWithRetry,
  InvestigationCancelledError,
} from '../investigations/investigation-runner';
import { DetectionContractValidators } from './detection.contracts';
import { DetectionRepository } from './detection.repository';
import type {
  DetectionDb,
  IncidentState,
  InvestigationExecuteJobPayload,
  InvestigationResponse,
} from './detection.types';

export interface InvestigationExecutionResult {
  investigationId: string;
  incidentId: string;
  investigationState: string;
  incidentState: IncidentState;
}

@Injectable()
export class InvestigationHandler {
  private readonly validators = new DetectionContractValidators();

  constructor(private readonly repo: DetectionRepository) {}

  signInternalJwt(secret: string): string {
    if (!secret) {
      throw new Error('INTERNAL_SERVICE_JWT_SECRET is required to call AI Engine');
    }
    return jwt.sign(
      {
        sub: 'incidentiq-worker',
        iss: 'incidentiq-worker',
        aud: 'ai-engine',
        role: 'internal_service',
        scope: 'investigations:execute',
      },
      secret,
      {
        algorithm: 'HS256',
        expiresIn: 120,
      },
    );
  }

  private getDb(): DetectionDb | null {
    const candidate = (this.repo as unknown as { db?: DetectionDb }).db;
    return candidate && typeof candidate.query === 'function' ? candidate : null;
  }

  private async isInvestigationCancelled(investigationId: string): Promise<boolean> {
    const db = this.getDb();
    if (!db) return false;
    try {
      const res = await db.query<{ state: string }>(
        `SELECT state FROM platform.investigations WHERE id = $1 LIMIT 1`,
        [investigationId],
      );
      return res.rows[0]?.state === 'CANCELLED';
    } catch {
      return false;
    }
  }

  private async persistCancellation(params: {
    projectId: string;
    investigationId: string;
    incidentId: string;
    latencyMs: number;
    reason?: string;
  }): Promise<void> {
    const db = this.getDb();
    if (!db) return;
    await db.withTransaction(async (client) => {
      await client.query(
        `UPDATE platform.investigations
         SET state = 'CANCELLED',
             stage = 'cancelled',
             error_message = COALESCE(error_message, $2),
             latency_ms = $3,
             finished_at = COALESCE(finished_at, now())
         WHERE id = $1`,
        [params.investigationId, params.reason ?? 'Cancelled', params.latencyMs],
      );
      await client.query(
        `UPDATE platform.incidents
         SET state = 'INVESTIGATION_FAILED', version = version + 1
         WHERE id = $1 AND state IN ('OPEN', 'INVESTIGATING')`,
        [params.incidentId],
      );
      await client.query(
        `INSERT INTO platform.audit_events (
           project_id, actor_type, action, resource_type, resource_id, metadata
         ) VALUES ($1, 'worker', 'investigation.cancelled', 'investigation', $2, $3::jsonb)`,
        [
          params.projectId,
          params.investigationId,
          JSON.stringify({ incident_id: params.incidentId, latency_ms: params.latencyMs }),
        ],
      );
    });
  }

  private async recordTokenUsageAndAudit(params: {
    projectId: string;
    investigationId: string;
    incidentId: string;
    investigationState: string;
    incidentState: IncidentState;
    tokenUsage: Record<string, unknown> | null;
    latencyMs: number;
  }): Promise<void> {
    const db = this.getDb();
    if (!db) return;
    try {
      if (params.tokenUsage) {
        await db.query(
          `UPDATE platform.investigations
           SET token_usage = $2::jsonb
           WHERE id = $1`,
          [params.investigationId, JSON.stringify(params.tokenUsage)],
        );
      }
      await db.query(
        `INSERT INTO platform.audit_events (
           project_id, actor_type, action, resource_type, resource_id, metadata
         ) VALUES ($1, 'worker', $2, 'investigation', $3, $4::jsonb)`,
        [
          params.projectId,
          params.investigationState === 'FAILED'
            ? 'investigation.failed'
            : 'investigation.completed',
          params.investigationId,
          JSON.stringify({
            incident_id: params.incidentId,
            investigation_state: params.investigationState,
            incident_state: params.incidentState,
            latency_ms: params.latencyMs,
            token_usage: params.tokenUsage,
          }),
        ],
      );
    } catch {
      // Non-fatal in minimal test doubles
    }
  }

  async execute(job: InvestigationExecuteJobPayload): Promise<InvestigationExecutionResult> {
    const startedAt = Date.now();

    if (await this.isInvestigationCancelled(job.investigation_id)) {
      return {
        investigationId: job.investigation_id,
        incidentId: job.incident_id,
        investigationState: 'CANCELLED',
        incidentState: 'INVESTIGATION_FAILED',
      };
    }

    await this.repo.markInvestigationRunning(job.investigation_id, job.incident_id);

    const providerMode = process.env.AI_PROVIDER === 'openai' ? 'openai' : 'fixture';
    const aiEngineUrl = (process.env.AI_ENGINE_URL ?? 'http://127.0.0.1:5000').replace(/\/+$/, '');
    const jwtSecret = process.env.INTERNAL_SERVICE_JWT_SECRET ?? '';
    const deadlineMs = Number(process.env.INVESTIGATION_DEADLINE_MS ?? 30_000);

    const requestBody = {
      schema_version: 1 as const,
      run_id: job.investigation_id,
      incident_id: job.incident_id,
      project_id: job.project_id,
      correlation_id: job.correlation_id,
      input_window: job.input_window,
      pinned_revisions: job.pinned_revisions,
      config: {
        provider_mode: providerMode,
        max_query_rewrites: 1,
        max_input_tokens: 4096,
        max_output_tokens: 1024,
      },
      deadline_ms: Number.isFinite(deadlineMs) && deadlineMs >= 1000 ? deadlineMs : 30_000,
    };

    try {
      this.validators.assertValid(
        this.validators.validateInvestigationRequest,
        requestBody,
        'InvestigationExecuteRequest',
      );

      const token = this.signInternalJwt(jwtSecret);
      const { response } = await executeAiEngineWithRetry({
        url: `${aiEngineUrl}/internal/v1/investigations/execute`,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(requestBody),
        deadlineMs: requestBody.deadline_ms,
        maxRetries: 2,
        baseDelayMs: 250,
        isCancelled: () => this.isInvestigationCancelled(job.investigation_id),
      });

      const tokenUsageHeader = response.headers.get('x-token-usage');
      let tokenUsage: Record<string, unknown> | null = null;
      if (tokenUsageHeader) {
        try {
          tokenUsage = JSON.parse(tokenUsageHeader) as Record<string, unknown>;
        } catch {
          tokenUsage = null;
        }
      }

      const data = (await response.json()) as InvestigationResponse;
      this.validators.assertValid(
        this.validators.validateInvestigationResponse,
        data,
        'InvestigationResponse',
      );

      const latencyMs = Date.now() - startedAt;

      if (
        data.status === 'cancelled' ||
        (await this.isInvestigationCancelled(job.investigation_id))
      ) {
        await this.persistCancellation({
          projectId: job.project_id,
          investigationId: job.investigation_id,
          incidentId: job.incident_id,
          latencyMs,
          reason: 'Investigation cancelled',
        });
        return {
          investigationId: job.investigation_id,
          incidentId: job.incident_id,
          investigationState: 'CANCELLED',
          incidentState: 'INVESTIGATION_FAILED',
        };
      }

      const persisted = await this.repo.completeInvestigationSuccess({
        projectId: job.project_id,
        investigationId: job.investigation_id,
        incidentId: job.incident_id,
        response: data,
        latencyMs,
      });

      await this.recordTokenUsageAndAudit({
        projectId: job.project_id,
        investigationId: job.investigation_id,
        incidentId: job.incident_id,
        investigationState: persisted.investigationState,
        incidentState: persisted.incidentState,
        tokenUsage,
        latencyMs,
      });

      return {
        investigationId: job.investigation_id,
        incidentId: job.incident_id,
        investigationState: persisted.investigationState,
        incidentState: persisted.incidentState,
      };
    } catch (err) {
      const latencyMs = Date.now() - startedAt;
      if (
        err instanceof InvestigationCancelledError ||
        (await this.isInvestigationCancelled(job.investigation_id))
      ) {
        await this.persistCancellation({
          projectId: job.project_id,
          investigationId: job.investigation_id,
          incidentId: job.incident_id,
          latencyMs,
          reason: 'Cancelled during execution',
        });
        return {
          investigationId: job.investigation_id,
          incidentId: job.incident_id,
          investigationState: 'CANCELLED',
          incidentState: 'INVESTIGATION_FAILED',
        };
      }

      const message = err instanceof Error ? err.message : String(err);
      await this.repo.completeInvestigationFailure({
        investigationId: job.investigation_id,
        incidentId: job.incident_id,
        errorMessage: message,
        latencyMs,
      });
      await this.recordTokenUsageAndAudit({
        projectId: job.project_id,
        investigationId: job.investigation_id,
        incidentId: job.incident_id,
        investigationState: 'FAILED',
        incidentState: 'INVESTIGATION_FAILED',
        tokenUsage: null,
        latencyMs,
      });
      return {
        investigationId: job.investigation_id,
        incidentId: job.incident_id,
        investigationState: 'FAILED',
        incidentState: 'INVESTIGATION_FAILED',
      };
    }
  }
}
