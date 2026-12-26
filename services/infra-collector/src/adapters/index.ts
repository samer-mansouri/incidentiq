import type { AdapterContext, NormalizedItem } from '../types.js';
import { normalizeAnsible } from './ansible.js';
import { normalizeArgocd } from './argocd.js';
import { normalizeConfiguration, normalizeDeployment } from './deployment.js';
import { normalizeDocker } from './docker.js';
import { normalizeHelm } from './helm.js';
import { normalizeKubernetes } from './kubernetes.js';
import { normalizeLinux } from './linux.js';
import { normalizeNginx } from './nginx.js';
import { normalizePostgresql } from './postgresql.js';
import { normalizePrometheus } from './prometheus.js';
import { normalizeRedis } from './redis.js';
import { normalizeTerraform } from './terraform.js';

export type AdapterFn = (raw: unknown, ctx: AdapterContext) => NormalizedItem[];

export const ADAPTERS: Record<string, AdapterFn> = {
  docker: normalizeDocker,
  kubernetes: normalizeKubernetes,
  terraform: normalizeTerraform,
  ansible: normalizeAnsible,
  helm: normalizeHelm,
  argocd: normalizeArgocd,
  alertmanager: normalizePrometheus,
  prometheus: normalizePrometheus,
  deployment: normalizeDeployment,
  configuration: normalizeConfiguration,
  nginx: normalizeNginx,
  postgresql: normalizePostgresql,
  redis: normalizeRedis,
  linux: normalizeLinux,
};

export const RECEIVER_ROUTES = [
  'terraform',
  'ansible',
  'helm',
  'argocd',
  'alertmanager',
  'deployment',
  'configuration',
  'nginx',
  'postgresql',
  'redis',
  'linux',
  'kubernetes',
] as const;

export {
  normalizeAnsible,
  normalizeArgocd,
  normalizeConfiguration,
  normalizeDeployment,
  normalizeDocker,
  normalizeHelm,
  normalizeKubernetes,
  normalizeLinux,
  normalizeNginx,
  normalizePostgresql,
  normalizePrometheus,
  normalizeRedis,
  normalizeTerraform,
};
