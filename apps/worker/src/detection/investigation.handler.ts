import { Injectable } from '@nestjs/common';
import * as jwt from 'jsonwebtoken';
import { DetectionContractValidators } from './detection.contracts';
import { DetectionRepository } from './detection.repository';
import type {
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

  async execute(job: InvestigationExecuteJobPayload): Promise<InvestigationExecutionResult> {
    const startedAt = Date.now();
    await this.repo.markInvestigationRunning(job.investigation_id, job.incident_id);

    const providerMode = process.env.AI_PROVIDER === 'openai' ? 'openai' : 'fixture';
    const aiEngineUrl = (process.env.AI_ENGINE_URL ?? 'http://127.0.0.1:5000').replace(/\/+$/, '');
    const jwtSecret = process.env.INTERNAL_SERVICE_JWT_SECRET ?? '';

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
      deadline_ms: 30_000,
    };

    try {
      this.validators.assertValid(
        this.validators.validateInvestigationRequest,
        requestBody,
        'InvestigationExecuteRequest',
      );

      const token = this.signInternalJwt(jwtSecret);
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), requestBody.deadline_ms);

      let response: Response;
      try {
        response = await fetch(`${aiEngineUrl}/internal/v1/investigations/execute`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify(requestBody),
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timeout);
      }

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new Error(`AI Engine returned HTTP ${response.status}: ${text.slice(0, 500)}`);
      }

      const data = (await response.json()) as InvestigationResponse;
      this.validators.assertValid(
        this.validators.validateInvestigationResponse,
        data,
        'InvestigationResponse',
      );

      const latencyMs = Date.now() - startedAt;
      const persisted = await this.repo.completeInvestigationSuccess({
        projectId: job.project_id,
        investigationId: job.investigation_id,
        incidentId: job.incident_id,
        response: data,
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
      const message = err instanceof Error ? err.message : String(err);
      await this.repo.completeInvestigationFailure({
        investigationId: job.investigation_id,
        incidentId: job.incident_id,
        errorMessage: message,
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
