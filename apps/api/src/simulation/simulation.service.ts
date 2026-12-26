import { HttpStatus, Injectable } from '@nestjs/common';
import * as jwt from 'jsonwebtoken';
import { AuditService } from '../audit/audit.service';
import { ApiException } from '../common/api-exception';
import { loadConfig } from '../config/env';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONTROLLER_TIMEOUT_MS = 10_000;

export interface SimulationContext {
  projectId: string;
  workspaceId: string;
  actorId: string;
}

interface SimulationRun {
  id: string;
  demo_project_id: string;
  [key: string]: unknown;
}

/**
 * Forwards simulator operations for callers the API has already authorized.
 * The controller accepts only operator tokens, which platform sessions never
 * carry, so a short-lived one is issued per request and stays on the server.
 */
@Injectable()
export class SimulationService {
  constructor(private readonly auditService: AuditService) {}

  async startRun(ctx: SimulationContext, body: Record<string, unknown>): Promise<SimulationRun> {
    const run = await this.call<SimulationRun>(ctx, 'POST', '/demo/runs', {
      seed: body.seed,
      workload_config: body.workload_config,
      demo_project_id: ctx.projectId,
    });
    await this.audit(ctx, 'simulation.run_started', run.id);
    return run;
  }

  async getRun(ctx: SimulationContext, runId: string): Promise<SimulationRun> {
    if (!UUID_RE.test(runId)) {
      throw new ApiException(HttpStatus.BAD_REQUEST, 'VALIDATION_ERROR', 'Invalid run identifier');
    }
    const run = await this.call<SimulationRun>(ctx, 'GET', `/demo/runs/${runId}`);
    if (run.demo_project_id !== ctx.projectId) {
      throw new ApiException(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'Simulation run not found');
    }
    return run;
  }

  async injectFault(ctx: SimulationContext, runId: string, body: unknown): Promise<unknown> {
    await this.getRun(ctx, runId);
    const fault = await this.call(ctx, 'POST', `/demo/runs/${runId}/faults`, body);
    await this.audit(ctx, 'simulation.fault_applied', runId);
    return fault;
  }

  async clearFault(ctx: SimulationContext, runId: string, faultId: string): Promise<unknown> {
    await this.getRun(ctx, runId);
    const res = await this.call(
      ctx,
      'DELETE',
      `/demo/runs/${runId}/faults/${encodeURIComponent(faultId)}`,
    );
    await this.audit(ctx, 'simulation.fault_cleared', runId);
    return res;
  }

  async stopRun(ctx: SimulationContext, runId: string): Promise<unknown> {
    await this.getRun(ctx, runId);
    const res = await this.call(ctx, 'POST', `/demo/runs/${runId}/stop`);
    await this.audit(ctx, 'simulation.run_stopped', runId);
    return res;
  }

  private async call<T = unknown>(
    ctx: SimulationContext,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> {
    const baseUrl = process.env.SIM_CONTROLLER_URL ?? 'http://127.0.0.1:4200';
    const token = jwt.sign(
      { sub: ctx.actorId, role: 'demo-operator' },
      loadConfig().jwtAccessSecret,
      { algorithm: 'HS256', expiresIn: 60 },
    );

    let status: number;
    let payload: Record<string, unknown>;
    try {
      const res = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(CONTROLLER_TIMEOUT_MS),
      });
      status = res.status;
      payload = (await res.json()) as Record<string, unknown>;
    } catch {
      throw new ApiException(
        HttpStatus.BAD_GATEWAY,
        'SIMULATOR_UNAVAILABLE',
        'The simulation controller could not be reached',
      );
    }

    if (status >= 200 && status < 300) return payload as T;
    if (status === 400 || status === 404 || status === 409) {
      throw new ApiException(
        status,
        String(payload.error ?? 'SIMULATOR_REJECTED').toUpperCase(),
        String(payload.message ?? 'The simulation controller rejected the request'),
      );
    }
    throw new ApiException(
      HttpStatus.BAD_GATEWAY,
      'SIMULATOR_ERROR',
      'The simulation controller could not complete the request',
    );
  }

  /** Fault details stay in the controller so they never reach investigation inputs. */
  private async audit(ctx: SimulationContext, action: string, runId: string): Promise<void> {
    await this.auditService.recordEvent({
      workspaceId: ctx.workspaceId,
      projectId: ctx.projectId,
      actorId: ctx.actorId,
      actorType: 'user',
      action,
      resourceType: 'simulation_run',
      resourceId: runId,
    });
  }
}
