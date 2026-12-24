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

export interface ControllerServerOptions {
  store: BenchmarkStore;
  logger: Logger;
  paymentUrl: string;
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
  timer: ReturnType<typeof setTimeout>;
  expiresAt: string;
}

interface ScenarioGroundTruth {
  expectedIncident: boolean;
  expectedCauseCategory: string | null;
  expectedOriginService: string | null;
  paymentPayload: {
    mode: 'none' | 'error_503' | 'latency';
    status_code?: number;
    latency_ms?: number;
    duration_seconds: number;
  } | null;
}

function resolveScenarioGroundTruth(input: FaultRequestInput): ScenarioGroundTruth {
  const scenario: AllowedScenarioId = input.scenario_id;
  if (scenario === 'S00') {
    return {
      expectedIncident: false,
      expectedCauseCategory: null,
      expectedOriginService: null,
      paymentPayload: null
    };
  }

  if (scenario === 'S01') {
    const statusCode =
      typeof input.parameters?.status_code === 'number'
        ? input.parameters.status_code
        : 503;
    return {
      expectedIncident: true,
      expectedCauseCategory: 'dependency_outage',
      expectedOriginService: 'payment',
      paymentPayload: {
        mode: 'error_503',
        status_code: statusCode,
        duration_seconds: input.duration_seconds
      }
    };
  }

  // S09: transient fault (short blip / latency) — not expected to trigger a sustained incident
  const mode = input.parameters?.mode === 'latency' ? 'latency' : 'error_503';
  const latencyMs =
    typeof input.parameters?.latency_ms === 'number' ? input.parameters.latency_ms : 500;
  const statusCode =
    typeof input.parameters?.status_code === 'number' ? input.parameters.status_code : 503;

  return {
    expectedIncident: false,
    expectedCauseCategory: 'transient_fault',
    expectedOriginService: 'payment',
    paymentPayload: {
      mode,
      status_code: statusCode,
      latency_ms: latencyMs,
      duration_seconds: input.duration_seconds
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
    appEnv,
    jwtSecret,
    staticOperatorToken,
    defaultSeed = 42,
    watchdogScaleMs = 1000
  } = options;

  const activeFaultsByRun = new Map<string, ActiveFaultEntry>();

  async function clearPaymentFault(traceCtx?: TraceContext): Promise<void> {
    const resp = await httpJson(`${paymentUrl.replace(/\/+$/, '')}/internal/fault`, {
      method: 'DELETE',
      traceCtx
    });
    if (!resp.ok) {
      throw new HttpError(502, 'upstream_fault_error', 'Failed to clear fault on sim-payment');
    }
  }

  async function deactivateFault(
    runId: string,
    options: { transitionToRecovering: boolean; traceCtx?: TraceContext }
  ): Promise<string | null> {
    const active = activeFaultsByRun.get(runId);
    if (!active) {
      return null;
    }

    clearTimeout(active.timer);
    activeFaultsByRun.delete(runId);

    await clearPaymentFault(options.traceCtx);
    const clearedAt = new Date().toISOString();
    await store.markLabelCleared(active.labelId, clearedAt);

    if (options.transitionToRecovering) {
      const currentRun = await store.getRun(runId);
      if (currentRun && currentRun.state === 'FAULT_ACTIVE') {
        await store.updateRunState(runId, 'RECOVERING');
      }
    }

    logger.info('Simulation policy cleared', options.traceCtx, {
      run_id: runId
    });

    return clearedAt;
  }

  const server = createServiceServer({
    serviceName: 'sim-controller',
    logger,
    readinessCheck: () => store.checkReady(),
    handler: async ({ req, res, url, traceCtx }) => {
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

        if (truth.paymentPayload === null) {
          // Baseline S00: ensure payment fault is cleared, record baseline ground truth
          await clearPaymentFault(traceCtx);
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

        const paymentResp = await httpJson(`${paymentUrl.replace(/\/+$/, '')}/internal/fault`, {
          method: 'POST',
          body: truth.paymentPayload,
          traceCtx
        });
        if (!paymentResp.ok) {
          throw new HttpError(502, 'upstream_fault_error', 'Failed to apply fault on sim-payment');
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
            ...(input.parameters ?? {})
          },
          fault_started_at: startedAt
        });

        await store.updateRunState(runId, 'FAULT_ACTIVE');

        const delayMs = Math.max(10, Math.trunc(input.duration_seconds * watchdogScaleMs));
        const expiresAt = new Date(Date.now() + delayMs).toISOString();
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
          timer,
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
          await clearPaymentFault(traceCtx);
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
      }
      activeFaultsByRun.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await store.close();
    }
  };
}
