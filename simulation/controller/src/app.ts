import type http from 'node:http';
import {
  createServiceServer,
  httpJson,
  HttpError,
  readJsonBody,
  sendJson,
  type Logger,
  type TraceContext
} from '@incidentiq/sim-shared';
import { authenticateDemoOperator } from './auth.js';
import type { BenchmarkStore, ScenarioRunRecord } from './benchmark-store.js';
import {
  assertTransitionState,
  validateCreateRunInput,
  validateFaultRequestInput,
  type AllowedScenarioId,
  type FaultRequestInput
} from './validation.js';

export type TargetFaultService = 'payment' | 'inventory' | 'order' | 'auth';

export interface ControllerServerOptions {
  store: BenchmarkStore;
  logger: Logger;
  paymentUrl: string;
  inventoryUrl?: string;
  orderUrl?: string;
  authUrl?: string;
  telemetryDropHandler?: (
    active: boolean,
    params?: { drop_rate: number; duration_seconds: number }
  ) => Promise<void> | void;
  appEnv: string;
  jwtSecret: string;
  staticOperatorToken?: string;
  defaultSeed?: number;
  /** Milliseconds per duration_seconds for watchdog timer (defaults to 1000). */
  watchdogScaleMs?: number;
}

interface ActiveFaultEntry {
  faultId: string;
  runId: string;
  labelId: string;
  targetService?: TargetFaultService;
  isTelemetryDrop?: boolean;
  timer: ReturnType<typeof setTimeout>;
  burstTimer?: ReturnType<typeof setTimeout>;
  expiresAt: string;
}

interface TelemetrySilenceState {
  active: boolean;
  dropRate: number;
  expiresAt: string | null;
  runId: string | null;
}

interface FaultTargetAction {
  kind: 'service' | 'telemetry_drop';
  service?: TargetFaultService;
  payload?: Record<string, unknown>;
  burstMs?: number;
  dropRate?: number;
}

interface ScenarioGroundTruth {
  expectedIncident: boolean;
  expectedCauseCategory: string | null;
  expectedOriginService: string | null;
  action: FaultTargetAction | null;
}

function getNumberParam(
  params: Record<string, string | number | boolean> | undefined,
  key: string,
  fallback: number,
  min: number,
  max: number
): number {
  const raw = params?.[key];
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  return Math.min(Math.max(raw, min), max);
}

function resolveScenarioGroundTruth(input: FaultRequestInput): ScenarioGroundTruth {
  const scenario: AllowedScenarioId = input.scenario_id;
  if (scenario === 'S00') {
    return {
      expectedIncident: false,
      expectedCauseCategory: null,
      expectedOriginService: null,
      action: null
    };
  }

  if (scenario === 'S01') {
    if (input.service !== 'payment') {
      throw new HttpError(400, 'invalid_request', 'S01 requires service=payment');
    }
    const statusCode = getNumberParam(input.parameters, 'status_code', 503, 500, 599);
    return {
      expectedIncident: true,
      expectedCauseCategory: 'dependency_outage',
      expectedOriginService: 'payment',
      action: {
        kind: 'service',
        service: 'payment',
        payload: {
          mode: 'error_503',
          status_code: statusCode,
          duration_seconds: input.duration_seconds
        }
      }
    };
  }

  if (scenario === 'S02') {
    if (input.service !== 'inventory') {
      throw new HttpError(400, 'invalid_request', 'S02 requires service=inventory');
    }
    const latencyMs = getNumberParam(input.parameters, 'latency_ms', 1500, 50, 10_000);
    return {
      expectedIncident: true,
      expectedCauseCategory: 'latency_degradation',
      expectedOriginService: 'inventory',
      action: {
        kind: 'service',
        service: 'inventory',
        payload: {
          mode: 'latency',
          latency_ms: latencyMs,
          duration_seconds: input.duration_seconds
        }
      }
    };
  }

  if (scenario === 'S03') {
    if (input.service !== 'inventory' && input.service !== 'order') {
      throw new HttpError(400, 'invalid_request', 'S03 requires service=inventory or service=order');
    }
    const statusCode = getNumberParam(input.parameters, 'status_code', 503, 500, 599);
    return {
      expectedIncident: true,
      expectedCauseCategory: 'database_connectivity',
      expectedOriginService: input.service,
      action: {
        kind: 'service',
        service: input.service,
        payload: {
          mode: 'db_error',
          status_code: statusCode,
          duration_seconds: input.duration_seconds
        }
      }
    };
  }

  if (scenario === 'S04') {
    if (input.service !== 'inventory' && input.service !== 'order') {
      throw new HttpError(400, 'invalid_request', 'S04 requires service=inventory or service=order');
    }
    const statusCode = getNumberParam(input.parameters, 'status_code', 503, 500, 599);
    const maxConcurrent = getNumberParam(input.parameters, 'max_concurrent', 1, 1, 20);
    const acquireTimeoutMs = getNumberParam(input.parameters, 'acquire_timeout_ms', 150, 10, 5000);
    const holdMs = getNumberParam(input.parameters, 'hold_ms', 200, 0, 5000);
    return {
      expectedIncident: true,
      expectedCauseCategory: 'pool_contention',
      expectedOriginService: input.service,
      action: {
        kind: 'service',
        service: input.service,
        payload: {
          mode: 'pool_contention',
          status_code: statusCode,
          max_concurrent: maxConcurrent,
          acquire_timeout_ms: acquireTimeoutMs,
          hold_ms: holdMs,
          duration_seconds: input.duration_seconds
        }
      }
    };
  }

  if (scenario === 'S05') {
    if (input.service !== 'auth') {
      throw new HttpError(400, 'invalid_request', 'S05 requires service=auth');
    }
    const fallbackLatencyMs = getNumberParam(
      input.parameters,
      'fallback_latency_ms',
      400,
      0,
      10_000
    );
    const statusCode = getNumberParam(input.parameters, 'status_code', 503, 500, 599);
    const failRequests = input.parameters?.fail_requests === true;
    return {
      expectedIncident: true,
      expectedCauseCategory: 'cache_failure',
      expectedOriginService: 'auth',
      action: {
        kind: 'service',
        service: 'auth',
        payload: {
          mode: 'cache_unavailable',
          fallback_latency_ms: fallbackLatencyMs,
          fail_requests: failRequests,
          status_code: statusCode,
          duration_seconds: input.duration_seconds
        }
      }
    };
  }

  if (scenario === 'S10') {
    const dropRate = getNumberParam(input.parameters, 'drop_rate', 1.0, 0.1, 1.0);
    return {
      expectedIncident: false,
      expectedCauseCategory: null,
      expectedOriginService: null,
      action: {
        kind: 'telemetry_drop',
        dropRate
      }
    };
  }

  // S09: transient fault (short isolated burst below detector persistence rule)
  if (
    input.service !== 'payment' &&
    input.service !== 'inventory' &&
    input.service !== 'order' &&
    input.service !== 'auth'
  ) {
    throw new HttpError(
      400,
      'invalid_request',
      'S09 requires service=payment, inventory, order, or auth'
    );
  }
  const mode = input.parameters?.mode === 'latency' ? 'latency' : 'error_503';
  const latencyMs = getNumberParam(input.parameters, 'latency_ms', 500, 50, 10_000);
  const statusCode = getNumberParam(input.parameters, 'status_code', 503, 500, 599);
  const burstMs = getNumberParam(input.parameters, 'burst_ms', 2000, 100, 4000);

  return {
    expectedIncident: false,
    expectedCauseCategory: 'transient_fault',
    expectedOriginService: input.service,
    action: {
      kind: 'service',
      service: input.service,
      burstMs,
      payload: {
        mode: input.service === 'payment' ? mode : 'latency',
        status_code: statusCode,
        latency_ms: latencyMs,
        duration_seconds: Math.max(1, Math.ceil(burstMs / 1000))
      }
    }
  };
}

function formatDemoRun(run: ScenarioRunRecord): ScenarioRunRecord {
  return {
    id: run.id,
    demo_project_id: run.demo_project_id,
    seed: run.seed,
    workload_config: run.workload_config,
    state: run.state,
    started_at: run.started_at,
    finished_at: run.finished_at
  };
}

export interface ControllerInstance {
  server: http.Server;
  close(): Promise<void>;
}

export function createControllerServer(options: ControllerServerOptions): ControllerInstance {
  const {
    store,
    logger,
    paymentUrl,
    inventoryUrl,
    orderUrl,
    authUrl,
    telemetryDropHandler,
    appEnv,
    jwtSecret,
    staticOperatorToken,
    defaultSeed = 42,
    watchdogScaleMs = 1000
  } = options;

  const serviceUrls: Record<TargetFaultService, string | undefined> = {
    payment: paymentUrl,
    inventory: inventoryUrl,
    order: orderUrl,
    auth: authUrl
  };

  const activeFaultsByRun = new Map<string, ActiveFaultEntry>();
  let telemetrySilence: TelemetrySilenceState = {
    active: false,
    dropRate: 0,
    expiresAt: null,
    runId: null
  };

  function resolveServiceBaseUrl(service: TargetFaultService): string {
    const raw = serviceUrls[service];
    if (!raw) {
      throw new HttpError(
        503,
        'service_not_configured',
        `Target simulation service ${service} URL is not configured`
      );
    }
    return raw.replace(/\/+$/, '');
  }

  async function clearServiceFault(
    service: TargetFaultService,
    traceCtx?: TraceContext
  ): Promise<void> {
    const baseUrl = resolveServiceBaseUrl(service);
    const resp = await httpJson(`${baseUrl}/internal/fault`, {
      method: 'DELETE',
      traceCtx
    });
    if (!resp.ok) {
      throw new HttpError(502, 'upstream_fault_error', `Failed to clear fault on sim-${service}`);
    }
  }

  async function clearAllConfiguredFaults(traceCtx?: TraceContext): Promise<void> {
    const configuredServices = (Object.keys(serviceUrls) as TargetFaultService[]).filter(
      (svc) => Boolean(serviceUrls[svc])
    );
    await Promise.all(configuredServices.map((svc) => clearServiceFault(svc, traceCtx)));
    if (telemetrySilence.active) {
      telemetrySilence = { active: false, dropRate: 0, expiresAt: null, runId: null };
      if (telemetryDropHandler) {
        await telemetryDropHandler(false);
      }
    }
  }

  async function deactivateFault(
    runId: string,
    opts: { transitionToRecovering: boolean; traceCtx?: TraceContext }
  ): Promise<string | null> {
    const active = activeFaultsByRun.get(runId);
    if (!active) {
      return null;
    }

    clearTimeout(active.timer);
    if (active.burstTimer) {
      clearTimeout(active.burstTimer);
    }
    activeFaultsByRun.delete(runId);

    if (active.isTelemetryDrop) {
      telemetrySilence = { active: false, dropRate: 0, expiresAt: null, runId: null };
      if (telemetryDropHandler) {
        await telemetryDropHandler(false);
      }
    } else if (active.targetService) {
      await clearServiceFault(active.targetService, opts.traceCtx);
    }

    const clearedAt = new Date().toISOString();
    await store.markLabelCleared(active.labelId, clearedAt);

    if (opts.transitionToRecovering) {
      const currentRun = await store.getRun(runId);
      if (currentRun && currentRun.state === 'FAULT_ACTIVE') {
        await store.updateRunState(runId, 'RECOVERING');
      }
    }

    logger.info('Simulation policy cleared', opts.traceCtx, {
      run_id: runId
    });

    return clearedAt;
  }

  const server = createServiceServer({
    serviceName: 'sim-controller',
    logger,
    readinessCheck: () => store.checkReady(),
    handler: async ({ req, res, url, traceCtx }) => {
      if (req.method === 'GET' && url.pathname === '/internal/telemetry-state') {
        sendJson(
          res,
          200,
          {
            telemetry_dropped: telemetrySilence.active,
            drop_rate: telemetrySilence.dropRate,
            expires_at: telemetrySilence.expiresAt
          },
          traceCtx
        );
        return;
      }

      if (!url.pathname.startsWith('/demo/')) {
        return;
      }

      if (appEnv !== 'simulation') {
        throw new HttpError(
          403,
          'simulation_disabled',
          'Simulation controller is only active when APP_ENV=simulation'
        );
      }

      authenticateDemoOperator(req.headers, jwtSecret, staticOperatorToken);

      // POST /demo/runs
      if (req.method === 'POST' && url.pathname === '/demo/runs') {
        const body = await readJsonBody<unknown>(req);
        const input = validateCreateRunInput(body, defaultSeed);
        const run = await store.createRun({
          demo_project_id: input.demo_project_id,
          seed: input.seed,
          workload_config: input.workload_config,
          state: 'RUNNING',
          started_at: new Date().toISOString()
        });

        logger.info('Demo run started', traceCtx, {
          run_id: run.id,
          state: run.state
        });

        sendJson(res, 201, formatDemoRun(run), traceCtx);
        return;
      }

      // GET /demo/runs/:id
      const runMatch = /^\/demo\/runs\/([^/]+)$/.exec(url.pathname);
      if (req.method === 'GET' && runMatch) {
        const runId = decodeURIComponent(runMatch[1]!);
        const run = await store.getRun(runId);
        if (!run) {
          throw new HttpError(404, 'run_not_found', `Demo run ${runId} not found`);
        }
        sendJson(res, 200, formatDemoRun(run), traceCtx);
        return;
      }

      // POST /demo/runs/:id/faults
      const faultCreateMatch = /^\/demo\/runs\/([^/]+)\/faults$/.exec(url.pathname);
      if (req.method === 'POST' && faultCreateMatch) {
        const runId = decodeURIComponent(faultCreateMatch[1]!);
        const run = await store.getRun(runId);
        if (!run) {
          throw new HttpError(404, 'run_not_found', `Demo run ${runId} not found`);
        }

        const body = await readJsonBody<unknown>(req);
        const input = validateFaultRequestInput(body);
        const truth = resolveScenarioGroundTruth(input);

        if (truth.action === null) {
          // Baseline S00: ensure any configured faults are cleared, record baseline ground truth
          await clearAllConfiguredFaults(traceCtx);
          const label = await store.createLabel({
            run_id: runId,
            scenario_id: input.scenario_id,
            expected_incident: truth.expectedIncident,
            expected_cause_category: truth.expectedCauseCategory,
            expected_origin_service: truth.expectedOriginService,
            fault_params: {
              service: input.service,
              duration_seconds: input.duration_seconds,
              ...(input.parameters ?? {})
            },
            fault_started_at: null
          });

          logger.info('Baseline run configured', traceCtx, {
            run_id: runId,
            state: run.state
          });

          sendJson(
            res,
            201,
            {
              fault_id: label.id,
              run_id: runId,
              active: false,
              expires_at: null,
              duration_seconds: input.duration_seconds
            },
            traceCtx
          );
          return;
        }

        assertTransitionState(run.state, 'FAULT_ACTIVE');

        if (activeFaultsByRun.has(runId)) {
          throw new HttpError(409, 'fault_already_active', 'A fault is already active for this run');
        }

        const delayMs = Math.max(10, Math.trunc(input.duration_seconds * watchdogScaleMs));
        const expiresAt = new Date(Date.now() + delayMs).toISOString();
        let targetService: TargetFaultService | undefined;
        let isTelemetryDrop = false;
        let burstTimer: ReturnType<typeof setTimeout> | undefined;

        if (truth.action.kind === 'telemetry_drop') {
          isTelemetryDrop = true;
          const dropRate = truth.action.dropRate ?? 1.0;
          telemetrySilence = {
            active: true,
            dropRate,
            expiresAt,
            runId
          };
          if (telemetryDropHandler) {
            await telemetryDropHandler(true, {
              drop_rate: dropRate,
              duration_seconds: input.duration_seconds
            });
          }
        } else {
          targetService = truth.action.service!;
          const targetBaseUrl = resolveServiceBaseUrl(targetService);
          const targetResp = await httpJson(`${targetBaseUrl}/internal/fault`, {
            method: 'POST',
            body: truth.action.payload,
            traceCtx
          });
          if (!targetResp.ok) {
            throw new HttpError(
              502,
              'upstream_fault_error',
              `Failed to apply fault on sim-${targetService}`
            );
          }

          if (truth.action.burstMs !== undefined) {
            const burstDelayMs = Math.max(
              10,
              Math.trunc((truth.action.burstMs / 1000) * watchdogScaleMs)
            );
            const svcForBurst = targetService;
            burstTimer = setTimeout(() => {
              void clearServiceFault(svcForBurst).catch(() => {
                logger.error('Failed to clear transient burst on target service', undefined, {
                  run_id: runId
                });
              });
            }, burstDelayMs);
            burstTimer.unref();
          }
        }

        const startedAt = new Date().toISOString();
        const label = await store.createLabel({
          run_id: runId,
          scenario_id: input.scenario_id,
          expected_incident: truth.expectedIncident,
          expected_cause_category: truth.expectedCauseCategory,
          expected_origin_service: truth.expectedOriginService,
          fault_params: {
            service: input.service,
            duration_seconds: input.duration_seconds,
            ...(isTelemetryDrop ? { telemetry_dropped: true } : {}),
            ...(input.parameters ?? {})
          },
          fault_started_at: startedAt
        });

        await store.updateRunState(runId, 'FAULT_ACTIVE');

        const timer = setTimeout(() => {
          void deactivateFault(runId, { transitionToRecovering: true }).catch(() => {
            logger.error('Watchdog failed to clear simulation policy', undefined, {
              run_id: runId
            });
          });
        }, delayMs);
        timer.unref();

        activeFaultsByRun.set(runId, {
          faultId: label.id,
          runId,
          labelId: label.id,
          targetService,
          isTelemetryDrop,
          timer,
          burstTimer,
          expiresAt
        });

        logger.info('Simulation policy activated', traceCtx, {
          run_id: runId,
          state: 'FAULT_ACTIVE'
        });

        sendJson(
          res,
          201,
          {
            fault_id: label.id,
            run_id: runId,
            active: true,
            expires_at: expiresAt,
            duration_seconds: input.duration_seconds
          },
          traceCtx
        );
        return;
      }

      // DELETE /demo/runs/:id/faults/:faultId
      const faultDeleteMatch = /^\/demo\/runs\/([^/]+)\/faults\/([^/]+)$/.exec(url.pathname);
      if (req.method === 'DELETE' && faultDeleteMatch) {
        const runId = decodeURIComponent(faultDeleteMatch[1]!);
        const faultId = decodeURIComponent(faultDeleteMatch[2]!);
        const run = await store.getRun(runId);
        if (!run) {
          throw new HttpError(404, 'run_not_found', `Demo run ${runId} not found`);
        }

        const active = activeFaultsByRun.get(runId);
        if (!active || active.faultId !== faultId) {
          throw new HttpError(404, 'fault_not_found', 'Active fault not found for run');
        }

        const clearedAt = await deactivateFault(runId, {
          transitionToRecovering: true,
          traceCtx
        });

        sendJson(
          res,
          200,
          {
            fault_id: faultId,
            run_id: runId,
            active: false,
            cleared_at: clearedAt
          },
          traceCtx
        );
        return;
      }

      // POST /demo/runs/:id/stop
      const stopMatch = /^\/demo\/runs\/([^/]+)\/stop$/.exec(url.pathname);
      if (req.method === 'POST' && stopMatch) {
        const runId = decodeURIComponent(stopMatch[1]!);
        const run = await store.getRun(runId);
        if (!run) {
          throw new HttpError(404, 'run_not_found', `Demo run ${runId} not found`);
        }

        if (run.state === 'FINISHED' || run.state === 'FAILED') {
          sendJson(res, 200, formatDemoRun(run), traceCtx);
          return;
        }

        if (activeFaultsByRun.has(runId)) {
          await deactivateFault(runId, {
            transitionToRecovering: true,
            traceCtx
          });
        } else if (run.state === 'FAULT_ACTIVE') {
          await clearAllConfiguredFaults(traceCtx);
          await store.updateRunState(runId, 'RECOVERING');
        }

        const refreshed = (await store.getRun(runId)) ?? run;
        assertTransitionState(refreshed.state, 'FINISHED');
        const finished = await store.updateRunState(
          runId,
          'FINISHED',
          new Date().toISOString()
        );

        logger.info('Demo run stopped', traceCtx, {
          run_id: runId,
          state: 'FINISHED'
        });

        sendJson(res, 200, formatDemoRun(finished!), traceCtx);
      }
    }
  });

  return {
    server,
    async close() {
      for (const entry of activeFaultsByRun.values()) {
        clearTimeout(entry.timer);
        if (entry.burstTimer) {
          clearTimeout(entry.burstTimer);
        }
      }
      activeFaultsByRun.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await store.close();
    }
  };
}
