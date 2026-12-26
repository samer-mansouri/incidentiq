import { Injectable } from '@nestjs/common';
import * as jwt from 'jsonwebtoken';
import {
  executeAiEngineWithRetry,
  InvestigationCancelledError,
} from '../investigations/investigation-runner';
import { investigationLimits } from './investigation.limits';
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

  private async getInvestigationExecutionState(investigationId: string): Promise<{
    state: string;
    providerMode: 'fixture' | 'openai' | null;
    modelId: string | null;
  } | null> {
    const db = this.getDb();
    if (!db) return null;
    try {
      const res = await db.query<{
        state: string;
        provider_mode?: 'fixture' | 'openai';
        model_id?: string | null;
      }>(
        `SELECT state, provider_mode, model_id FROM platform.investigations WHERE id = $1 LIMIT 1`,
        [investigationId],
      );
      const row = res.rows[0];
      if (!row) return null;
      return {
        state: row.state,
        providerMode:
          row.provider_mode === 'openai' || row.provider_mode === 'fixture'
            ? row.provider_mode
            : null,
        modelId: row.model_id ?? null,
      };
    } catch {
      return null;
    }
  }

  private async isInvestigationCancelled(investigationId: string): Promise<boolean> {
    const execState = await this.getInvestigationExecutionState(investigationId);
    return execState?.state === 'CANCELLED';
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
    modelId?: string | null;
    promptVersion?: string | null;
    providerMode?: string | null;
    langfuseTraceId?: string | null;
    latencyMs: number;
  }): Promise<void> {
    const db = this.getDb();
    if (!db) return;
    try {
      if (params.tokenUsage || params.modelId || params.providerMode) {
        await db.query(
          `UPDATE platform.investigations
           SET token_usage = COALESCE($2::jsonb, token_usage),
               model_id = COALESCE($3, model_id),
               prompt_version = COALESCE($4, prompt_version),
               provider_mode = COALESCE($5, provider_mode),
               langfuse_trace_id = COALESCE($6, langfuse_trace_id)
           WHERE id = $1`,
          [
            params.investigationId,
            params.tokenUsage ? JSON.stringify(params.tokenUsage) : null,
            params.modelId ?? null,
            params.promptVersion ?? null,
            params.providerMode ?? null,
            params.langfuseTraceId ?? null,
          ],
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

    const execState = await this.getInvestigationExecutionState(job.investigation_id);
    if (
      execState?.state === 'CANCELLED' ||
      execState?.state === 'SUCCEEDED' ||
      execState?.state === 'PARTIAL' ||
      execState?.state === 'FAILED'
    ) {
      return {
        investigationId: job.investigation_id,
        incidentId: job.incident_id,
        investigationState: execState.state,
        incidentState:
          execState.state === 'SUCCEEDED' || execState.state === 'PARTIAL'
            ? 'REVIEW_REQUIRED'
            : 'INVESTIGATION_FAILED',
      };
    }

    const workerProviderMode: 'fixture' | 'openai' =
      process.env.AI_PROVIDER === 'openai' ? 'openai' : 'fixture';
    const pinnedProviderMode: 'fixture' | 'openai' =
      execState?.providerMode ?? job.provider_mode ?? workerProviderMode;
    const pinnedModelId = execState?.modelId ?? job.model_id ?? undefined;

    if (
      (execState?.providerMode || job.provider_mode) &&
      pinnedProviderMode !== workerProviderMode
    ) {
      const latencyMs = Date.now() - startedAt;
      const mismatchMsg = `Provider configuration mismatch: investigation pinned to ${pinnedProviderMode} but worker configured for ${workerProviderMode}`;
      await this.repo.completeInvestigationFailure({
        investigationId: job.investigation_id,
        incidentId: job.incident_id,
        errorMessage: mismatchMsg,
        latencyMs,
      });
      await this.recordTokenUsageAndAudit({
        projectId: job.project_id,
        investigationId: job.investigation_id,
        incidentId: job.incident_id,
        investigationState: 'FAILED',
        incidentState: 'INVESTIGATION_FAILED',
        tokenUsage: null,
        providerMode: pinnedProviderMode,
        latencyMs,
      });
      return {
        investigationId: job.investigation_id,
        incidentId: job.incident_id,
        investigationState: 'FAILED',
        incidentState: 'INVESTIGATION_FAILED',
      };
    }

    await this.repo.markInvestigationRunning(job.investigation_id, job.incident_id);

    const providerMode = pinnedProviderMode;
    const aiEngineUrl = (process.env.AI_ENGINE_URL ?? 'http://127.0.0.1:5000').replace(/\/+$/, '');
    const jwtSecret = process.env.INTERNAL_SERVICE_JWT_SECRET ?? '';
    const deadlineMs = Number(process.env.INVESTIGATION_DEADLINE_MS ?? 90_000);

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
        ...(pinnedModelId ? { model_id: pinnedModelId } : {}),
        ...investigationLimits(),
      },
      deadline_ms: Number.isFinite(deadlineMs) && deadlineMs >= 1000 ? deadlineMs : 45_000,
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
        // A lost answer may already have been paid for, so only an explicit refusal is retried.
        retryLostAnswers: providerMode !== 'openai',
        baseDelayMs: 250,
        isCancelled: () => this.isInvestigationCancelled(job.investigation_id),
      });

      const parseOptionalInt = (val: string | null): number | null => {
        if (val === null || val === '') return null;
        const n = Number(val);
        return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : null;
      };

      const data = (await response.json()) as InvestigationResponse;
      this.validators.assertValid(
        this.validators.validateInvestigationResponse,
        data,
        'InvestigationResponse',
      );

      const latencyMs = Date.now() - startedAt;

      const headerInputTokens = parseOptionalInt(response.headers.get('x-ai-input-tokens'));
      const headerOutputTokens = parseOptionalInt(response.headers.get('x-ai-output-tokens'));
      const headerTotalTokens = parseOptionalInt(response.headers.get('x-ai-total-tokens'));
      const headerModelId = response.headers.get('x-ai-model-id') || data.model?.id || null;
      const headerPromptVersion = response.headers.get('x-ai-prompt-version') || data.model?.prompt_version || null;
      const headerProviderMode = response.headers.get('x-ai-provider-mode') || data.model?.provider_mode || providerMode;

      if (headerProviderMode !== providerMode) {
        throw new Error(
          `Provider execution mismatch: expected ${providerMode} but AI Engine executed with ${headerProviderMode}`,
        );
      }
      const headerUsageSource = response.headers.get('x-ai-token-usage-source');
      const headerModelCalls = parseOptionalInt(response.headers.get('x-ai-model-calls'));
      const headerLangfuseTraceId = response.headers.get('x-langfuse-trace-id') || data.model?.langfuse_trace_id || null;

      let tokenUsage: Record<string, unknown> | null = null;
      const tokenUsageHeader = response.headers.get('x-token-usage');
      if (tokenUsageHeader) {
        try {
          tokenUsage = JSON.parse(tokenUsageHeader) as Record<string, unknown>;
        } catch {
          tokenUsage = null;
        }
      } else if (headerInputTokens !== null || headerOutputTokens !== null || headerTotalTokens !== null) {
        const inTok = headerInputTokens ?? 0;
        const outTok = headerOutputTokens ?? 0;
        const totalTok = headerTotalTokens ?? inTok + outTok;
        let estimatedCostUsd: number | null = null;
        if (headerProviderMode === 'fixture') {
          estimatedCostUsd = 0;
        } else if (typeof data.execution?.estimated_cost_usd === 'number') {
          estimatedCostUsd = data.execution.estimated_cost_usd;
        } else if (headerProviderMode === 'openai' && headerModelId) {
          if (headerModelId.includes('gpt-4o-mini')) {
            estimatedCostUsd = Number(((inTok * 0.15 + outTok * 0.6) / 1_000_000).toFixed(8));
          } else if (headerModelId.includes('gpt-4.1-mini')) {
            estimatedCostUsd = Number(((inTok * 0.4 + outTok * 1.6) / 1_000_000).toFixed(8));
          } else if (headerModelId.includes('gpt-4.1')) {
            estimatedCostUsd = Number(((inTok * 2.0 + outTok * 8.0) / 1_000_000).toFixed(8));
          } else if (headerModelId.includes('gpt-4o')) {
            estimatedCostUsd = Number(((inTok * 2.5 + outTok * 10.0) / 1_000_000).toFixed(8));
          }
        }
        tokenUsage = {
          input_tokens: headerInputTokens,
          output_tokens: headerOutputTokens,
          total_tokens: totalTok,
          source: headerUsageSource ?? (headerProviderMode === 'fixture' ? 'estimated' : 'unknown'),
          model_id: headerModelId,
          model_calls: headerModelCalls,
          embedding_usage: data.execution?.embedding_tokens ? { estimated_tokens: data.execution.embedding_tokens } : null,
          latency_ms: latencyMs,
          estimated_cost_usd: estimatedCostUsd,
        };
      }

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
        modelId: headerModelId,
        promptVersion: headerPromptVersion,
        providerMode: headerProviderMode,
        langfuseTraceId: headerLangfuseTraceId,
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
