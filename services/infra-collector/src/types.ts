export const COLLECTOR_VERSION = '0.1.0';

export type SourceType =
  | 'docker'
  | 'kubernetes'
  | 'terraform'
  | 'ansible'
  | 'helm'
  | 'argocd'
  | 'nginx'
  | 'postgresql'
  | 'redis'
  | 'linux'
  | 'prometheus'
  | 'deployment'
  | 'configuration';

export type InfraEnvironment = 'simulation' | 'staging' | 'development' | 'test';

export type Severity = 'info' | 'warning' | 'error' | 'critical';

export type InfraCategory =
  | 'lifecycle'
  | 'health'
  | 'resource'
  | 'scheduling'
  | 'deployment'
  | 'configuration'
  | 'connectivity'
  | 'access'
  | 'provisioning'
  | 'automation'
  | 'alert';

export type PrimitiveAttribute = string | number | boolean | null;

export interface InfraEvent {
  schema_version: 1;
  event_key: string;
  source_type: SourceType;
  environment: InfraEnvironment;
  cluster?: string | null;
  namespace?: string | null;
  service?: string | null;
  resource_kind?: string | null;
  resource_name?: string | null;
  workload?: string | null;
  container?: string | null;
  host?: string | null;
  event_time: string;
  observed_time: string;
  severity: Severity;
  category: InfraCategory;
  operation: string;
  execution_id?: string | null;
  correlation_id?: string | null;
  trace_id?: string | null;
  span_id?: string | null;
  revision?: string | null;
  previous_revision?: string | null;
  message: string;
  attributes?: Record<string, PrimitiveAttribute>;
}

export interface InfraEventBatch {
  schema_version: 1;
  events: InfraEvent[];
}

export type DeploymentKind = 'deploy' | 'rollback' | 'config';

export type DeploymentStatus = 'started' | 'succeeded' | 'failed';

export interface ConfigChange {
  key: string;
  before: string | null;
  after: string | null;
}

export interface DeploymentRecord {
  schema_version: 1;
  external_key: string;
  service: string;
  environment: InfraEnvironment;
  kind: DeploymentKind;
  revision: string;
  previous_revision?: string | null;
  commit_sha?: string | null;
  image_digest?: string | null;
  status: DeploymentStatus;
  change_summary?: string;
  config_changes?: ConfigChange[];
  started_at: string;
  finished_at?: string | null;
}

export type NormalizedItem = InfraEvent | DeploymentRecord;

export function isDeploymentRecord(item: NormalizedItem): item is DeploymentRecord {
  return 'external_key' in item;
}

export interface AdapterContext {
  environment: InfraEnvironment;
  cluster?: string | null;
  namespace?: string | null;
  host?: string | null;
  serviceMap: Record<string, string>;
  labelFilter?: Record<string, string>;
  allowedUnits?: string[];
  slowQueryMs?: number;
  now?: () => string;
}

export interface HeartbeatPayload {
  collector_version: string;
  queue_depth: number;
  dropped: number;
  delivered: number;
  last_error: string | null;
}
