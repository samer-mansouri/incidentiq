import { randomUUID } from 'node:crypto';
import pg from 'pg';
import type { Pool as PgPool, PoolClient, QueryResult, QueryResultRow } from 'pg';
import type { AllowedScenarioId, ScenarioRunState, WorkloadConfig } from './validation.js';

const { Pool } = pg;

export interface ScenarioExpectedLabel {
  expectedIncident: boolean;
  expectedCauseCategory: string | null;
  expectedOriginService: string | null;
}

export const SCENARIO_EXPECTED_LABELS: Record<AllowedScenarioId, ScenarioExpectedLabel> = {
  S00: { expectedIncident: false, expectedCauseCategory: null, expectedOriginService: null },
  S01: { expectedIncident: true, expectedCauseCategory: 'dependency_outage', expectedOriginService: 'payment' },
  S02: { expectedIncident: true, expectedCauseCategory: 'latency_degradation', expectedOriginService: 'inventory' },
  S03: { expectedIncident: true, expectedCauseCategory: 'database_connectivity', expectedOriginService: null },
  S04: { expectedIncident: true, expectedCauseCategory: 'pool_contention', expectedOriginService: null },
  S05: { expectedIncident: true, expectedCauseCategory: 'cache_failure', expectedOriginService: 'auth' },
  S06: { expectedIncident: true, expectedCauseCategory: 'slow_query', expectedOriginService: 'inventory' },
  S07: { expectedIncident: true, expectedCauseCategory: 'database_deadlock', expectedOriginService: 'inventory' },
  S08: { expectedIncident: true, expectedCauseCategory: 'retry_storm', expectedOriginService: 'order' },
  S09: { expectedIncident: false, expectedCauseCategory: 'transient_fault', expectedOriginService: null },
  S10: { expectedIncident: false, expectedCauseCategory: null, expectedOriginService: null },
  S11: { expectedIncident: true, expectedCauseCategory: 'bad_release', expectedOriginService: 'order' },
  S12: { expectedIncident: true, expectedCauseCategory: 'config_regression', expectedOriginService: 'inventory' },
  S13: { expectedIncident: true, expectedCauseCategory: 'cpu_pressure', expectedOriginService: 'payment' },
  S14: { expectedIncident: true, expectedCauseCategory: 'memory_pressure', expectedOriginService: 'payment' },
  S15: { expectedIncident: true, expectedCauseCategory: 'transient_error_rate', expectedOriginService: 'payment' },
  S16: { expectedIncident: true, expectedCauseCategory: 'simultaneous_failures', expectedOriginService: null },
  S17: { expectedIncident: true, expectedCauseCategory: 'compound_timeout', expectedOriginService: 'inventory' }
};

export interface ScenarioRunRecord {
  id: string;
  demo_project_id: string;
  seed: number;
  workload_config: WorkloadConfig;
  state: ScenarioRunState;
  started_at: string | null;
  finished_at: string | null;
}

export interface CreateScenarioRunParams {
  demo_project_id: string;
  seed: number;
  workload_config: WorkloadConfig;
  state: ScenarioRunState;
  started_at: string;
}

export interface CreateBenchmarkLabelParams {
  run_id: string;
  scenario_id: string;
  expected_incident: boolean;
  expected_cause_category: string | null;
  expected_origin_service: string | null;
  fault_params: Record<string, unknown>;
  fault_started_at: string | null;
}

export interface BenchmarkLabelRecord extends CreateBenchmarkLabelParams {
  id: string;
  fault_cleared_at: string | null;
  created_at: string;
}

export interface BenchmarkStore {
  checkReady(): Promise<boolean>;
  createRun(params: CreateScenarioRunParams): Promise<ScenarioRunRecord>;
  getRun(id: string): Promise<ScenarioRunRecord | null>;
  updateRunState(
    id: string,
    state: ScenarioRunState,
    finishedAt?: string | null
  ): Promise<ScenarioRunRecord | null>;
  createLabel(params: CreateBenchmarkLabelParams): Promise<BenchmarkLabelRecord>;
  markLabelCleared(labelId: string, clearedAt: string): Promise<void>;
  close(): Promise<void>;
}

interface ScenarioRunRow extends QueryResultRow {
  id: string;
  demo_project_id: string;
  seed: number;
  workload_config: WorkloadConfig;
  state: ScenarioRunState;
  started_at: Date | string | null;
  finished_at: Date | string | null;
}

interface BenchmarkLabelRow extends QueryResultRow {
  id: string;
  run_id: string;
  scenario_id: string;
  expected_incident: boolean;
  expected_cause_category: string | null;
  expected_origin_service: string | null;
  fault_params: Record<string, unknown>;
  fault_started_at: Date | string | null;
  fault_cleared_at: Date | string | null;
  created_at: Date | string;
}

function toIsoOrNull(val: Date | string | null): string | null {
  if (val === null) return null;
  return val instanceof Date ? val.toISOString() : String(val);
}

function mapRunRow(row: ScenarioRunRow): ScenarioRunRecord {
  return {
    id: row.id,
    demo_project_id: row.demo_project_id,
    seed: row.seed,
    workload_config: row.workload_config,
    state: row.state,
    started_at: toIsoOrNull(row.started_at),
    finished_at: toIsoOrNull(row.finished_at)
  };
}

function mapLabelRow(row: BenchmarkLabelRow): BenchmarkLabelRecord {
  return {
    id: row.id,
    run_id: row.run_id,
    scenario_id: row.scenario_id,
    expected_incident: row.expected_incident,
    expected_cause_category: row.expected_cause_category,
    expected_origin_service: row.expected_origin_service,
    fault_params: row.fault_params,
    fault_started_at: toIsoOrNull(row.fault_started_at),
    fault_cleared_at: toIsoOrNull(row.fault_cleared_at),
    created_at: toIsoOrNull(row.created_at) ?? new Date().toISOString()
  };
}

export interface BenchmarkQueryable {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[]
  ): Promise<QueryResult<R>>;
  end?(): Promise<void>;
}

export function createBenchmarkPool(
  connectionString = process.env.DATABASE_URL_BENCHMARK
): PgPool {
  if (!connectionString) {
    throw new Error('DATABASE_URL_BENCHMARK is required for benchmark ground-truth storage');
  }

  const pool = new Pool({
    connectionString,
    max: 5,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000
  });

  pool.on('connect', (client: PoolClient) => {
    void client.query('SET search_path TO benchmark');
  });

  return pool;
}

export class PgBenchmarkStore implements BenchmarkStore {
  constructor(private readonly db: BenchmarkQueryable) {}

  async checkReady(): Promise<boolean> {
    try {
      await this.db.query('SELECT 1');
      return true;
    } catch {
      return false;
    }
  }

  async createRun(params: CreateScenarioRunParams): Promise<ScenarioRunRecord> {
    const res = await this.db.query<ScenarioRunRow>(
      `INSERT INTO benchmark.scenario_runs
         (demo_project_id, seed, workload_config, state, started_at)
       VALUES ($1, $2, $3::jsonb, $4, $5)
       RETURNING id, demo_project_id, seed, workload_config, state, started_at, finished_at`,
      [
        params.demo_project_id,
        params.seed,
        JSON.stringify(params.workload_config),
        params.state,
        params.started_at
      ]
    );
    return mapRunRow(res.rows[0]!);
  }

  async getRun(id: string): Promise<ScenarioRunRecord | null> {
    const res = await this.db.query<ScenarioRunRow>(
      `SELECT id, demo_project_id, seed, workload_config, state, started_at, finished_at
       FROM benchmark.scenario_runs
       WHERE id = $1`,
      [id]
    );
    const row = res.rows[0];
    return row ? mapRunRow(row) : null;
  }

  async updateRunState(
    id: string,
    state: ScenarioRunState,
    finishedAt?: string | null
  ): Promise<ScenarioRunRecord | null> {
    const res = await this.db.query<ScenarioRunRow>(
      `UPDATE benchmark.scenario_runs
       SET state = $2,
           finished_at = COALESCE($3::timestamptz, finished_at)
       WHERE id = $1
       RETURNING id, demo_project_id, seed, workload_config, state, started_at, finished_at`,
      [id, state, finishedAt ?? null]
    );
    const row = res.rows[0];
    return row ? mapRunRow(row) : null;
  }

  async createLabel(params: CreateBenchmarkLabelParams): Promise<BenchmarkLabelRecord> {
    const res = await this.db.query<BenchmarkLabelRow>(
      `INSERT INTO benchmark.benchmark_labels
         (run_id, scenario_id, expected_incident, expected_cause_category, expected_origin_service, fault_params, fault_started_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
       RETURNING id, run_id, scenario_id, expected_incident, expected_cause_category, expected_origin_service, fault_params, fault_started_at, fault_cleared_at, created_at`,
      [
        params.run_id,
        params.scenario_id,
        params.expected_incident,
        params.expected_cause_category,
        params.expected_origin_service,
        JSON.stringify(params.fault_params),
        params.fault_started_at
      ]
    );
    return mapLabelRow(res.rows[0]!);
  }

  async markLabelCleared(labelId: string, clearedAt: string): Promise<void> {
    await this.db.query(
      `UPDATE benchmark.benchmark_labels
       SET fault_cleared_at = $2
       WHERE id = $1`,
      [labelId, clearedAt]
    );
  }

  async close(): Promise<void> {
    if (this.db.end) {
      await this.db.end();
    }
  }
}

export class InMemoryBenchmarkStore implements BenchmarkStore {
  public readonly runs = new Map<string, ScenarioRunRecord>();
  public readonly labels = new Map<string, BenchmarkLabelRecord>();

  async checkReady(): Promise<boolean> {
    return true;
  }

  async createRun(params: CreateScenarioRunParams): Promise<ScenarioRunRecord> {
    const record: ScenarioRunRecord = {
      id: randomUUID(),
      demo_project_id: params.demo_project_id,
      seed: params.seed,
      workload_config: params.workload_config,
      state: params.state,
      started_at: params.started_at,
      finished_at: null
    };
    this.runs.set(record.id, record);
    return { ...record };
  }

  async getRun(id: string): Promise<ScenarioRunRecord | null> {
    const found = this.runs.get(id);
    return found ? { ...found } : null;
  }

  async updateRunState(
    id: string,
    state: ScenarioRunState,
    finishedAt?: string | null
  ): Promise<ScenarioRunRecord | null> {
    const found = this.runs.get(id);
    if (!found) return null;
    const updated: ScenarioRunRecord = {
      ...found,
      state,
      finished_at: finishedAt !== undefined ? finishedAt : found.finished_at
    };
    this.runs.set(id, updated);
    return { ...updated };
  }

  async createLabel(params: CreateBenchmarkLabelParams): Promise<BenchmarkLabelRecord> {
    const record: BenchmarkLabelRecord = {
      id: randomUUID(),
      ...params,
      fault_cleared_at: null,
      created_at: new Date().toISOString()
    };
    this.labels.set(record.id, record);
    return { ...record };
  }

  async markLabelCleared(labelId: string, clearedAt: string): Promise<void> {
    const found = this.labels.get(labelId);
    if (found) {
      this.labels.set(labelId, { ...found, fault_cleared_at: clearedAt });
    }
  }

  async close(): Promise<void> {
    // no-op
  }
}
