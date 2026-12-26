import { HttpError } from '@incidentiq/sim-shared';

export type ScenarioRunState =
  | 'CREATED'
  | 'RUNNING'
  | 'FAULT_ACTIVE'
  | 'RECOVERING'
  | 'FINISHED'
  | 'FAILED';

export type AllowedScenarioId =
  | 'S00'
  | 'S01'
  | 'S02'
  | 'S03'
  | 'S04'
  | 'S05'
  | 'S06'
  | 'S07'
  | 'S08'
  | 'S09'
  | 'S10'
  | 'S11'
  | 'S12'
  | 'S13'
  | 'S14'
  | 'S15'
  | 'S16'
  | 'S17';

export type FaultServiceName =
  | 'gateway'
  | 'auth'
  | 'order'
  | 'inventory'
  | 'payment'
  | 'collector';

export interface WorkloadMix {
  browse: number;
  auth: number;
  checkout: number;
  order_lookup: number;
}

export interface WorkloadConfig {
  target_rps: number;
  duration_seconds: number;
  warmup_seconds: number;
  mix: WorkloadMix;
}

export interface CreateRunInput {
  demo_project_id: string;
  seed: number;
  workload_config: WorkloadConfig;
}

export interface FaultRequestInput {
  scenario_id: AllowedScenarioId;
  service: FaultServiceName;
  duration_seconds: number;
  parameters?: Record<string, string | number | boolean>;
}

const ALLOWED_SCENARIOS = new Set<string>([
  'S00',
  'S01',
  'S02',
  'S03',
  'S04',
  'S05',
  'S06',
  'S07',
  'S08',
  'S09',
  'S10',
  'S11',
  'S12',
  'S13',
  'S14',
  'S15',
  'S16',
  'S17'
]);
const ALLOWED_SERVICES = new Set<string>([
  'gateway',
  'auth',
  'order',
  'inventory',
  'payment',
  'collector'
]);

const STATE_TRANSITIONS: Record<ScenarioRunState, readonly ScenarioRunState[]> = {
  CREATED: ['RUNNING', 'FAILED'],
  RUNNING: ['FAULT_ACTIVE', 'FINISHED', 'FAILED'],
  FAULT_ACTIVE: ['RECOVERING', 'FAILED'],
  RECOVERING: ['FINISHED', 'FAULT_ACTIVE', 'FAILED'],
  FINISHED: [],
  FAILED: []
};

export function canTransitionState(from: ScenarioRunState, to: ScenarioRunState): boolean {
  return STATE_TRANSITIONS[from].includes(to);
}

export function assertTransitionState(from: ScenarioRunState, to: ScenarioRunState): void {
  if (!canTransitionState(from, to)) {
    throw new HttpError(409, 'invalid_state_transition', `Cannot transition from ${from} to ${to}`);
  }
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function assertInRange(val: unknown, name: string, min: number, max: number, integer = false): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    throw new HttpError(400, 'invalid_request', `${name} must be a finite number`);
  }
  if (integer && !Number.isInteger(val)) {
    throw new HttpError(400, 'invalid_request', `${name} must be an integer`);
  }
  if (val < min || val > max) {
    throw new HttpError(400, 'invalid_request', `${name} must be between ${min} and ${max}`);
  }
  return val;
}

export function validateCreateRunInput(body: unknown, defaultSeed = 42): CreateRunInput {
  if (!isPlainObject(body)) {
    throw new HttpError(400, 'invalid_request', 'Request body must be a JSON object');
  }

  const demoProjectId = body.demo_project_id;
  if (typeof demoProjectId !== 'string' || demoProjectId.trim().length === 0) {
    throw new HttpError(400, 'invalid_request', 'demo_project_id is required');
  }

  const seed =
    body.seed === undefined
      ? defaultSeed
      : assertInRange(body.seed, 'seed', -2_147_483_648, 2_147_483_647, true);

  if (!isPlainObject(body.workload_config)) {
    throw new HttpError(400, 'invalid_request', 'workload_config is required');
  }

  const wc = body.workload_config;
  const allowedWcKeys = new Set(['target_rps', 'duration_seconds', 'warmup_seconds', 'mix']);
  for (const key of Object.keys(wc)) {
    if (!allowedWcKeys.has(key)) {
      throw new HttpError(400, 'invalid_request', `Unexpected workload_config property: ${key}`);
    }
  }

  const targetRps = assertInRange(wc.target_rps, 'workload_config.target_rps', 1, 30, false);
  const durationSeconds = assertInRange(
    wc.duration_seconds,
    'workload_config.duration_seconds',
    10,
    1800,
    true
  );
  const warmupSeconds = assertInRange(
    wc.warmup_seconds,
    'workload_config.warmup_seconds',
    0,
    300,
    true
  );

  if (!isPlainObject(wc.mix)) {
    throw new HttpError(400, 'invalid_request', 'workload_config.mix is required');
  }

  const mixObj = wc.mix;
  const mixKeys = ['browse', 'auth', 'checkout', 'order_lookup'] as const;
  for (const key of Object.keys(mixObj)) {
    if (!mixKeys.includes(key as (typeof mixKeys)[number])) {
      throw new HttpError(400, 'invalid_request', `Unexpected mix property: ${key}`);
    }
  }

  const browse = assertInRange(mixObj.browse, 'workload_config.mix.browse', 0, 1);
  const auth = assertInRange(mixObj.auth, 'workload_config.mix.auth', 0, 1);
  const checkout = assertInRange(mixObj.checkout, 'workload_config.mix.checkout', 0, 1);
  const orderLookup = assertInRange(mixObj.order_lookup, 'workload_config.mix.order_lookup', 0, 1);

  const mixSum = browse + auth + checkout + orderLookup;
  if (mixSum < 0.99 || mixSum > 1.01) {
    throw new HttpError(400, 'invalid_request', 'workload_config.mix weights must sum to 1.0');
  }

  return {
    demo_project_id: demoProjectId.trim(),
    seed,
    workload_config: {
      target_rps: targetRps,
      duration_seconds: durationSeconds,
      warmup_seconds: warmupSeconds,
      mix: {
        browse,
        auth,
        checkout,
        order_lookup: orderLookup
      }
    }
  };
}

export function validateFaultRequestInput(
  body: unknown,
  options: { minDurationSeconds?: number; maxDurationSeconds?: number } = {}
): FaultRequestInput {
  const minDuration = options.minDurationSeconds ?? 5;
  const maxDuration = options.maxDurationSeconds ?? 300;

  if (!isPlainObject(body)) {
    throw new HttpError(400, 'invalid_request', 'Request body must be a JSON object');
  }

  const allowedKeys = new Set(['scenario_id', 'service', 'duration_seconds', 'parameters']);
  for (const key of Object.keys(body)) {
    if (!allowedKeys.has(key)) {
      throw new HttpError(400, 'invalid_request', `Unexpected property: ${key}`);
    }
  }

  if (typeof body.scenario_id !== 'string' || !ALLOWED_SCENARIOS.has(body.scenario_id)) {
    throw new HttpError(
      400,
      'invalid_scenario',
      'scenario_id must be one of the allowlisted scenarios: S00-S17'
    );
  }

  if (typeof body.service !== 'string' || !ALLOWED_SERVICES.has(body.service)) {
    throw new HttpError(400, 'invalid_request', 'service must be a valid simulation service');
  }

  const durationSeconds = assertInRange(
    body.duration_seconds,
    'duration_seconds',
    minDuration,
    maxDuration,
    true
  );

  let parameters: Record<string, string | number | boolean> | undefined;
  if (body.parameters !== undefined) {
    if (!isPlainObject(body.parameters)) {
      throw new HttpError(400, 'invalid_request', 'parameters must be a JSON object');
    }
    const entries = Object.entries(body.parameters);
    if (entries.length > 16) {
      throw new HttpError(400, 'invalid_request', 'parameters cannot exceed 16 properties');
    }
    parameters = {};
    for (const [k, v] of entries) {
      if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') {
        throw new HttpError(
          400,
          'invalid_request',
          `parameters.${k} must be a string, number, or boolean`
        );
      }
      parameters[k] = v;
    }
  }

  return {
    scenario_id: body.scenario_id as AllowedScenarioId,
    service: body.service as FaultServiceName,
    duration_seconds: durationSeconds,
    parameters
  };
}
