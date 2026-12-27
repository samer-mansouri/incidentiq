import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import {
  ingestNginxChunk,
  NginxAccessAggregator,
} from '../src/adapters/nginx.js';
import {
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
} from '../src/adapters/index.js';
import { CHANGED_MASK } from '../src/redact.js';
import {
  type AdapterContext,
  type DeploymentRecord,
  type InfraEvent,
  isDeploymentRecord,
  type NormalizedItem,
} from '../src/types.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const fixturesDir = join(__dirname, '..', '..', 'src', 'test', 'fixtures');
const schemasDir = join(__dirname, '..', '..', '..', '..', 'packages', 'contracts', 'schemas');

const ajv = new Ajv2020.default({ strict: true, allowUnionTypes: true, allErrors: true });
addFormats.default(ajv);

for (const file of [
  'infra-event.schema.json',
  'infra-event-batch.schema.json',
  'deployment-record.schema.json',
]) {
  const schema = JSON.parse(readFileSync(join(schemasDir, file), 'utf8')) as { $id: string };
  ajv.addSchema(schema, schema.$id);
}

const validateEvent = ajv.getSchema('https://incidentiq.local/schemas/infra-event.schema.json')!;
const validateBatch = ajv.getSchema(
  'https://incidentiq.local/schemas/infra-event-batch.schema.json',
)!;
const validateDeployment = ajv.getSchema(
  'https://incidentiq.local/schemas/deployment-record.schema.json',
)!;

function readFixture(name: string): string {
  return readFileSync(join(fixturesDir, name), 'utf8');
}

function readJsonFixture(name: string): unknown {
  return JSON.parse(readFixture(name));
}

function assertValidItems(items: NormalizedItem[], label: string): {
  events: InfraEvent[];
  deployments: DeploymentRecord[];
} {
  const events: InfraEvent[] = [];
  const deployments: DeploymentRecord[] = [];
  for (const item of items) {
    if (isDeploymentRecord(item)) {
      const ok = Boolean(validateDeployment(item));
      assert.ok(
        ok,
        `${label} deployment failed schema validation: ${JSON.stringify(validateDeployment.errors)} payload=${JSON.stringify(item)}`,
      );
      deployments.push(item);
    } else {
      const ok = Boolean(validateEvent(item));
      assert.ok(
        ok,
        `${label} event failed schema validation: ${JSON.stringify(validateEvent.errors)} payload=${JSON.stringify(item)}`,
      );
      events.push(item);
    }
  }
  if (events.length > 0) {
    const batchOk = Boolean(validateBatch({ schema_version: 1, events: events.slice(0, 200) }));
    assert.ok(
      batchOk,
      `${label} batch failed schema validation: ${JSON.stringify(validateBatch.errors)}`,
    );
  }
  return { events, deployments };
}

const baseCtx: AdapterContext = {
  environment: 'staging',
  cluster: 'lab-1',
  namespace: 'shop',
  host: 'worker-01',
  serviceMap: {
    'order-service-1': 'order',
    'payment-service-1': 'payment',
    'order-app': 'order',
    'api.example.local': 'gateway',
  },
  labelFilter: {
    'com.docker.compose.project': 'incidentiq',
  },
  now: () => '2026-12-26T04:55:00.000Z',
};

describe('infra-collector adapters and contract validation', () => {
  it('docker: filters by label allowlist, normalizes events and stats thresholds', () => {
    const rawEvents = readJsonFixture('docker-events.json') as unknown[];
    const items = rawEvents.flatMap((entry) => normalizeDocker(entry, baseCtx));
    const { events } = assertValidItems(items, 'docker-events');

    // oom event has wrong compose project label and must be filtered out
    assert.equal(events.length, 4);
    assert.equal(events[0]!.operation, 'die');
    assert.equal(events[0]!.severity, 'critical');
    assert.equal(events[0]!.service, 'order');
    assert.equal(events[1]!.operation, 'health_unhealthy');
    assert.equal(events[1]!.category, 'health');
    assert.equal(events[2]!.operation, 'image_pull_failed');
    assert.equal(events[3]!.operation, 'network_connect_error');

    const stats = readJsonFixture('docker-stats.json');
    const statItems = normalizeDocker(stats, baseCtx);
    const { events: statEvents } = assertValidItems(statItems, 'docker-stats');
    assert.equal(statEvents.length, 2);
    assert.deepEqual(
      statEvents.map((e) => e.operation).sort(),
      ['cpu_throttled', 'memory_high'],
    );
    assert.ok(statEvents.every((e) => e.category === 'resource'));

    // Below thresholds emits nothing
    const healthyStats = {
      name: '/order-service-1',
      labels: { 'com.docker.compose.project': 'incidentiq' },
      memory_stats: { usage: 100, limit: 1000 },
      cpu_stats: { throttling_data: { periods: 100, throttled_periods: 5 } },
      precpu_stats: { throttling_data: { periods: 80, throttled_periods: 4 } },
    };
    assert.equal(normalizeDocker(healthyStats, baseCtx).length, 0);

    // Missing precpu_stats or zero delta must NOT fall back to lifetime totals
    const noPrecpuStats = {
      name: '/order-service-1',
      labels: { 'com.docker.compose.project': 'incidentiq' },
      cpu_stats: { throttling_data: { periods: 1000, throttled_periods: 900 } },
    };
    assert.equal(normalizeDocker(noPrecpuStats, baseCtx).length, 0);

    const zeroDeltaStats = {
      name: '/order-service-1',
      labels: { 'com.docker.compose.project': 'incidentiq' },
      cpu_stats: { throttling_data: { periods: 1000, throttled_periods: 900 } },
      precpu_stats: { throttling_data: { periods: 1000, throttled_periods: 900 } },
    };
    assert.equal(normalizeDocker(zeroDeltaStats, baseCtx).length, 0);
  });

  it('docker: resolves service by SERVICE_MAP, compose label, k8s label, then container name without replica suffix', () => {
    const mapCtx: AdapterContext = {
      environment: 'test',
      serviceMap: { 'billing-worker-1': 'billing' },
      labelFilter: { 'com.docker.compose.project': 'incidentiq' },
      now: () => '2026-12-26T04:55:00.000Z',
    };
    const makeEvt = (name: string, labels: Record<string, string>) => ({
      Type: 'container',
      Action: 'start',
      Actor: {
        ID: 'abc123',
        Attributes: {
          name,
          'com.docker.compose.project': 'incidentiq',
          ...labels,
        },
      },
      time: 1766724728,
    });

    assert.equal(normalizeDocker(makeEvt('prometheus', { 'incidentiq.monitored': 'false' }), mapCtx).length, 0);

    const [paused] = normalizeDocker({ ...makeEvt('order-1', {}), Action: 'pause' }, mapCtx);
    assert.equal(paused!.operation, 'pause');
    assert.equal(paused!.severity, 'error');
    assert.equal(normalizeDocker({ ...makeEvt('order-1', {}), Action: 'unpause' }, mapCtx)[0]!.severity, 'info');

    // 1. SERVICE_MAP beats compose and k8s labels
    const mapped = normalizeDocker(
      makeEvt('billing-worker-1', {
        'com.docker.compose.service': 'compose-name',
        'app.kubernetes.io/name': 'k8s-name',
      }),
      mapCtx,
    );
    assert.equal(mapped[0]!.service, 'billing');

    // 2. compose service beats k8s label and container name
    const fromCompose = normalizeDocker(
      makeEvt('raw-name-1', {
        'com.docker.compose.service': 'compose-svc',
        'app.kubernetes.io/name': 'k8s-svc',
      }),
      mapCtx,
    );
    assert.equal(fromCompose[0]!.service, 'compose-svc');

    // 3. app.kubernetes.io/name beats container name
    const fromK8s = normalizeDocker(
      makeEvt('raw-name-1', {
        'app.kubernetes.io/name': 'k8s-svc',
      }),
      mapCtx,
    );
    assert.equal(fromK8s[0]!.service, 'k8s-svc');

    // 4. raw container name fallback strips trailing replica suffix (-1 / _2)
    const fromDash = normalizeDocker(makeEvt('worker-api-1', {}), mapCtx);
    assert.equal(fromDash[0]!.service, 'worker-api');
    const fromUnderscore = normalizeDocker(makeEvt('worker-api_2', {}), mapCtx);
    assert.equal(fromUnderscore[0]!.service, 'worker-api');
  });

  it('kubernetes: names the workload instead of a generated pod or replica set name', () => {
    const service = (kind: string, name: string) =>
      (normalizeKubernetes({ kind: 'Event', reason: 'BackOff', type: 'Warning', involvedObject: { kind, name, namespace: 'lab' } }, baseCtx) as InfraEvent[])[0]!;
    assert.equal(service('Pod', 'storefront-77fc49cd7b-m8trk').service, 'storefront');
    assert.equal(service('Pod', 'storefront-77fc49cd7b-m8trk').resource_name, 'storefront-77fc49cd7b-m8trk');
    assert.equal(service('Pod', 'node-agent-f7ggs').service, 'node-agent');
    assert.equal(service('Pod', 'orders-db-0').service, 'orders-db');
    assert.equal(service('ReplicaSet', 'storefront-6dd7747cc').service, 'storefront');
    assert.equal(service('Deployment', 'payment-service').service, 'payment-service');
    assert.equal(service('Pod', 'payment-service').service, 'payment-service');
  });

  it('kubernetes: reads list items that carry no kind, as the API server returns them', () => {
    const killed = {
      metadata: { name: 'storefront-65c574df97-nfprd', namespace: 'lab', labels: { 'app.kubernetes.io/name': 'storefront' } },
      status: { containerStatuses: [{ name: 'storefront', restartCount: 3, state: { waiting: { reason: 'CrashLoopBackOff' } }, lastState: { terminated: { reason: 'OOMKilled', exitCode: 137 } } }] },
    };
    const events = normalizeKubernetes({ kind: 'PodList', apiVersion: 'v1', items: [killed] }, baseCtx) as InfraEvent[];
    assert.deepEqual(events.map((e) => [e.operation, e.service]), [['CrashLoopBackOff', 'storefront'], ['OOMKilled', 'storefront']]);
    const short = { metadata: { name: 'ledger', namespace: 'lab' }, spec: { replicas: 1 }, status: {} };
    assert.equal((normalizeKubernetes({ kind: 'DeploymentList', items: [short] }, baseCtx) as InfraEvent[])[0]?.operation, 'ReplicaMismatch');
    assert.deepEqual(normalizeKubernetes({ kind: 'SecretList', items: [{ metadata: { name: 'x' } }] }, baseCtx), []);
  });

  it('kubernetes: handles events, pods, deployments and ignores Secrets/ConfigMaps', () => {
    const raw = readJsonFixture('kubernetes.json');
    const { events } = assertValidItems(normalizeKubernetes(raw, baseCtx), 'kubernetes');
    const ops = events.map((e) => e.operation);
    assert.ok(ops.includes('Unhealthy'));
    assert.ok(ops.includes('FailedScheduling'));
    assert.ok(ops.includes('CrashLoopBackOff'));
    assert.ok(ops.includes('OOMKilled'));
    assert.ok(ops.includes('ReplicaMismatch'));
    assert.ok(ops.includes('ProgressDeadlineExceeded'));
    const serialized = JSON.stringify(events);
    assert.ok(!serialized.includes('db-credentials'));
    assert.ok(!serialized.includes('should-never-be-read'));
    assert.ok(!serialized.includes('SECRET_TOKEN'));
  });

  it('terraform: normalizes JSONL stream and redacts planted secrets and attribute values', () => {
    const raw = readFixture('terraform.jsonl');
    const { events } = assertValidItems(normalizeTerraform(raw, baseCtx), 'terraform');
    assert.equal(events.length, 5);
    assert.ok(events.some((e) => e.operation === 'apply_errored' && e.severity === 'error'));
    assert.ok(events.some((e) => e.operation === 'change_summary_apply'));

    const serialized = JSON.stringify(events);
    assert.ok(!serialized.includes('PLANTED_TF_DB_PASSWORD_123'));
    assert.ok(!serialized.includes('PLANTED_TF_URL_PASS'));
    assert.ok(!serialized.includes('AKIAIOSFODNN7EXAMPLE'));
    assert.ok(serialized.includes('[REDACTED]'));
  });

  it('ansible: emits allowlisted fields, skips no_log details, redacts secrets', () => {
    const raw = readJsonFixture('ansible.json');
    const { events } = assertValidItems(normalizeAnsible(raw, baseCtx), 'ansible');
    assert.ok(events.some((e) => e.operation === 'task_changed' && e.attributes?.rc === 0));
    assert.ok(events.some((e) => e.operation === 'task_unreachable' && e.severity === 'error'));
    assert.ok(events.some((e) => e.operation === 'playbook_stats'));
    const noLogFailed = events.find((e) => e.host === 'web-02' && e.operation === 'task_failed');
    assert.ok(noLogFailed);
    assert.ok(noLogFailed.message.includes('no_log'));
    // Changed no_log task on web-01 must be skipped entirely
    assert.ok(!events.some((e) => e.host === 'web-01' && e.resource_name === 'Rotate API secret'));

    const serialized = JSON.stringify(events);
    assert.ok(!serialized.includes('PLANTED_ANSIBLE_TOKEN_XYZ'));
    assert.ok(!serialized.includes('SUPER_SECRET_SHOULD_NOT_APPEAR'));
    assert.ok(!serialized.includes('ANOTHER_SECRET_SHOULD_NOT_APPEAR'));
  });

  it('helm: emits deployment records and failed events without values or manifests', () => {
    const raw = readJsonFixture('helm-history.json');
    const { events, deployments } = assertValidItems(normalizeHelm(raw, baseCtx), 'helm');
    assert.equal(deployments.length, 2);
    assert.equal(deployments[0]!.status, 'succeeded');
    assert.equal(deployments[1]!.status, 'failed');
    assert.equal(events.length, 1);
    assert.equal(events[0]!.operation, 'helm_failed');
    const serialized = JSON.stringify({ events, deployments });
    assert.ok(!serialized.includes('MUST_NEVER_APPEAR'));
  });

  it('argocd: normalizes Application status, history, and notification webhooks', () => {
    const raw = readJsonFixture('argocd.json');
    const { events, deployments } = assertValidItems(normalizeArgocd(raw, baseCtx), 'argocd');
    assert.ok(events.some((e) => e.operation === 'sync_outofsync'));
    assert.ok(events.some((e) => e.operation === 'health_degraded' && e.severity === 'error'));
    assert.ok(events.some((e) => e.operation === 'operation_failed'));
    assert.ok(deployments.length >= 2);

    const webhook = normalizeArgocd(
      {
        app: 'order-app',
        namespace: 'shop',
        event: 'on-sync-failed',
        health_status: 'Degraded',
        sync_status: 'OutOfSync',
        revision: 'deadbeef1234',
      },
      baseCtx,
    );
    const { events: whEvents } = assertValidItems(webhook, 'argocd-webhook');
    assert.equal(whEvents.length, 1);
    assert.equal(whEvents[0]!.severity, 'error');
  });

  it('nginx: aggregates 5xx per 30s window and strips query strings and client IPs', () => {
    const raw = readFixture('nginx-log.txt');
    const { events } = assertValidItems(normalizeNginx(raw, baseCtx), 'nginx');
    const windowEvent = events.find((e) => e.operation === 'http_5xx_ratio');
    assert.ok(windowEvent);
    assert.equal(windowEvent.attributes?.total_requests, 4);
    assert.equal(windowEvent.attributes?.error_5xx_count, 2);
    assert.equal(windowEvent.attributes?.error_5xx_ratio, 0.5);
    assert.ok(events.some((e) => e.operation === 'upstream_timeout'));
    assert.ok(events.some((e) => e.operation === 'no_live_upstreams' && e.severity === 'critical'));

    const serialized = JSON.stringify(events);
    assert.ok(!serialized.includes('secretQuery123'));
    assert.ok(!serialized.includes('leak456'));
    assert.ok(!serialized.includes('topsecret'));
    assert.ok(!serialized.includes('203.0.113.42'));
    assert.ok(!serialized.includes('198.51.100.7'));

    // Shared aggregator across multiple polls emits ONE event for the 30s window
    const shared = new NginxAccessAggregator();
    const chunk1 = '{"time_iso8601":"2026-12-26T04:50:05Z","host":"api.example.local","status":200,"request_uri":"/a"}';
    const chunk2 = '{"time_iso8601":"2026-12-26T04:50:15Z","host":"api.example.local","status":503,"request_uri":"/a"}';
    const duringWindow = Date.parse('2026-12-26T04:50:20Z');
    assert.equal(ingestNginxChunk(chunk1, baseCtx, shared, duringWindow).length, 0);
    assert.equal(ingestNginxChunk(chunk2, baseCtx, shared, duringWindow).length, 0);
    const afterWindow = Date.parse('2026-12-26T04:50:40Z');
    const flushed = ingestNginxChunk('', baseCtx, shared, afterWindow);
    assert.equal(flushed.length, 1);
    assert.equal(flushed[0]!.attributes?.total_requests, 2);
    assert.equal(flushed[0]!.attributes?.error_5xx_count, 1);
  });

  it('postgresql: handles jsonlog and stderr and replaces SQL literals with ?', () => {
    const raw = readFixture('postgresql-log.txt');
    const { events } = assertValidItems(normalizePostgresql(raw, baseCtx), 'postgresql');
    assert.equal(events.length, 4);
    assert.ok(events.some((e) => e.operation === 'deadlock_detected' && e.attributes?.sqlstate === '40P01'));
    assert.ok(events.some((e) => e.operation === 'too_many_connections' && e.severity === 'critical'));
    assert.ok(events.some((e) => e.operation === 'statement_timeout' && e.attributes?.sqlstate === '57014'));
    assert.ok(events.some((e) => e.operation === 'slow_statement'));

    const serialized = JSON.stringify(events);
    assert.ok(!serialized.includes('PLANTED_PG_SECRET_999'));
    assert.ok(!serialized.includes('PLANTED_PG_HASH_888'));
    assert.ok(!serialized.includes('PLANTED_PG_SLOW_TOKEN'));
    assert.ok(!serialized.includes('alice@example.com'));
    assert.ok(serialized.includes('?'));
  });

  it('redis: parses INFO thresholds and log lines', () => {
    const infoRaw = readFixture('redis-info.txt');
    const { events: infoEvents } = assertValidItems(normalizeRedis(infoRaw, baseCtx), 'redis-info');
    assert.deepEqual(
      infoEvents.map((e) => e.operation).sort(),
      ['evictions', 'loading', 'memory_high', 'rejected_connections', 'replication_link_down'],
    );

    const logRaw = readFixture('redis-log.txt');
    const { events: logEvents } = assertValidItems(normalizeRedis(logRaw, baseCtx), 'redis-log');
    assert.deepEqual(
      logEvents.map((e) => e.operation).sort(),
      ['connection_reset', 'oom_command_not_allowed'],
    );
  });

  it('linux: restricts to allowlisted units and excludes user/command fields', () => {
    const raw = readFixture('linux-journal.jsonl');
    const { events } = assertValidItems(normalizeLinux(raw, baseCtx), 'linux');
    assert.equal(events.length, 3);
    assert.deepEqual(
      events.map((e) => e.operation).sort(),
      ['disk_full', 'oom_killer', 'service_failed'],
    );
    const serialized = JSON.stringify(events);
    assert.ok(!serialized.includes('sshd.service'));
    assert.ok(!serialized.includes('/etc/shadow'));
    assert.ok(!serialized.includes('bash'));
  });

  it('prometheus: maps Alertmanager v4 firing and resolved alerts', () => {
    const raw = readJsonFixture('alertmanager.json');
    const { events } = assertValidItems(normalizePrometheus(raw, baseCtx), 'prometheus');
    assert.equal(events.length, 2);
    assert.equal(events[0]!.category, 'alert');
    assert.equal(events[0]!.operation, 'firing');
    assert.equal(events[0]!.severity, 'critical');
    assert.equal(events[1]!.operation, 'resolved');
    assert.equal(events[1]!.severity, 'info');
  });

  it('deployment & configuration: validates records and masks secret-like config keys', () => {
    const depRaw = readJsonFixture('deployment.json');
    const { deployments: depRecords, events: depEvents } = assertValidItems(
      normalizeDeployment(depRaw, baseCtx),
      'deployment',
    );
    assert.equal(depRecords.length, 1);
    assert.equal(depEvents.length, 1);
    assert.equal(depRecords[0]!.service, 'payment');
    assert.equal(depRecords[0]!.environment, 'staging');

    const cfgRaw = readJsonFixture('configuration.json');
    const { deployments: cfgRecords, events: cfgEvents } = assertValidItems(
      normalizeConfiguration(cfgRaw, baseCtx),
      'configuration',
    );
    assert.equal(cfgRecords.length, 1);
    assert.equal(cfgEvents.length, 1);
    const changes = cfgRecords[0]!.config_changes!;
    assert.deepEqual(changes[0], { key: 'POOL_MAX', before: '20', after: '5' });
    assert.deepEqual(changes[1], { key: 'DB_PASSWORD', before: CHANGED_MASK, after: CHANGED_MASK });
    assert.deepEqual(changes[2], { key: 'API_TOKEN', before: CHANGED_MASK, after: CHANGED_MASK });

    const serialized = JSON.stringify({ cfgRecords, cfgEvents });
    assert.ok(!serialized.includes('PLANTED_OLD_DB_PASS'));
    assert.ok(!serialized.includes('PLANTED_NEW_DB_PASS'));
    assert.ok(!serialized.includes('PLANTED_OLD_TOKEN'));
    assert.ok(!serialized.includes('PLANTED_NEW_TOKEN'));
  });
});
