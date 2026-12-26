import * as crypto from 'node:crypto';
import * as http from 'node:http';
import * as jwt from 'jsonwebtoken';
import {
  computeIncidentFingerprint,
  DetectionRepository,
  DetectionService,
  getWindowBounds,
  InvestigationHandler,
  type AlertRecord,
  type DetectionDb,
  type DetectionDbClient,
  type DetectorWindowRecord,
  type IncidentRecord,
  type InvestigationExecuteJobPayload,
  type InvestigationRecord,
  type QueryResultLike,
  type TelemetryEventRecord,
  evaluateErrorRateWindow,
  latencyThreshold,
} from '../src/detection';

interface StoredEvidence {
  id: string;
  project_id: string;
  investigation_id: string;
  local_id: string;
  kind: string;
  source_ref: string;
  source_revision: string | null;
  excerpt: string;
  content_hash: string;
}

interface StoredFinding {
  id: string;
  project_id: string;
  investigation_id: string;
  structured_output: unknown;
  validation_status: string;
  validation_issues: unknown;
}

interface StoredOutbox {
  id: string;
  event_type: string;
  project_id: string;
  correlation_id: string;
  payload: Record<string, unknown>;
}

interface StoredAudit {
  id: string;
  project_id: string;
  actor_type: string;
  action: string;
  resource_type: string;
  resource_id: string;
  metadata: Record<string, unknown>;
}

class InMemoryDetectionDb implements DetectionDb, DetectionDbClient {
  telemetryEvents: TelemetryEventRecord[] = [];
  detectorWindows: Array<DetectorWindowRecord & { id: string; created_at: string }> = [];
  alerts: AlertRecord[] = [];
  incidents: IncidentRecord[] = [];
  incidentAlerts: Array<{ project_id: string; incident_id: string; alert_id: string }> = [];
  investigations: InvestigationRecord[] = [];
  outbox: StoredOutbox[] = [];
  evidence: StoredEvidence[] = [];
  findings: StoredFinding[] = [];
  auditEvents: StoredAudit[] = [];
  knowledgeSources: Array<{ project_id: string; status: string; active_revision_id: string | null }> = [];

  async withTransaction<T>(fn: (client: DetectionDbClient) => Promise<T>): Promise<T> {
    return fn(this);
  }

  async query<T = Record<string, unknown>>(
    text: string,
    params: unknown[] = [],
  ): Promise<QueryResultLike<T>> {
    const sql = text.replace(/\s+/g, ' ').trim();

    if (sql.startsWith('SELECT id, project_id, event_id, service_slug')) {
      const [projectId, startIso, endIso] = params as [string, string, string];
      const startMs = Date.parse(startIso);
      const endMs = Date.parse(endIso);
      const rows = this.telemetryEvents
        .filter((e) => {
          const t = Date.parse(e.event_time);
          return e.project_id === projectId && t >= startMs && t < endMs;
        })
        .sort((a, b) => Date.parse(a.event_time) - Date.parse(b.event_time));
      return { rows: rows as unknown as T[], rowCount: rows.length };
    }

    if (sql.includes('FROM platform.detector_windows') && sql.includes('AND window_start = $5')) {
      const [projectId, ruleId, ruleVersion, scopeKey, windowStart] = params as [
        string,
        string,
        string,
        string,
        string,
      ];
      const targetMs = Date.parse(windowStart);
      const found = this.detectorWindows.filter(
        (w) =>
          w.project_id === projectId &&
          w.rule_id === ruleId &&
          w.rule_version === ruleVersion &&
          w.scope_key === scopeKey &&
          Date.parse(w.window_start) === targetMs,
      );
      return { rows: found as unknown as T[], rowCount: found.length };
    }

    if (sql.includes('FROM platform.detector_windows') && sql.includes('ORDER BY window_start DESC')) {
      const [projectId, ruleId, ruleVersion, scopeKey, limit] = params as [
        string,
        string,
        string,
        string,
        number,
      ];
      const found = this.detectorWindows
        .filter(
          (w) =>
            w.project_id === projectId &&
            w.rule_id === ruleId &&
            w.rule_version === ruleVersion &&
            w.scope_key === scopeKey,
        )
        .sort((a, b) => Date.parse(b.window_start) - Date.parse(a.window_start))
        .slice(0, limit);
      return { rows: found as unknown as T[], rowCount: found.length };
    }

    if (sql.startsWith('INSERT INTO platform.detector_windows')) {
      const [projectId, ruleId, ruleVersion, scopeKey, windowStart, windowEnd, metricsJson, result] =
        params as [string, string, string, string, string, string, string, DetectorWindowRecord['result']];
      const metrics = JSON.parse(metricsJson);
      const existing = this.detectorWindows.find(
        (w) =>
          w.project_id === projectId &&
          w.rule_id === ruleId &&
          w.rule_version === ruleVersion &&
          w.scope_key === scopeKey &&
          Date.parse(w.window_start) === Date.parse(windowStart),
      );
      if (existing) {
        existing.metrics = metrics;
        existing.result = result;
        return { rows: [existing] as unknown as T[], rowCount: 1 };
      }
      const created = {
        id: crypto.randomUUID(),
        project_id: projectId,
        rule_id: ruleId,
        rule_version: ruleVersion,
        scope_key: scopeKey,
        window_start: windowStart,
        window_end: windowEnd,
        metrics,
        result,
        created_at: new Date().toISOString(),
      };
      this.detectorWindows.push(created);
      return { rows: [created] as unknown as T[], rowCount: 1 };
    }

    if (sql.startsWith('INSERT INTO platform.alerts')) {
      const [id, projectId, detectorWindowId, alertKey, fingerprint, severity, summary, evidenceJson, createdAt] =
        params as [
          string,
          string,
          string | null,
          string,
          string,
          AlertRecord['severity'],
          string,
          string,
          string,
        ];
      const exists = this.alerts.some(
        (a) => a.project_id === projectId && a.alert_key === alertKey,
      );
      if (exists) {
        return { rows: [], rowCount: 0 };
      }
      const alert: AlertRecord = {
        id,
        project_id: projectId,
        detector_window_id: detectorWindowId,
        alert_key: alertKey,
        fingerprint,
        severity,
        summary,
        evidence: JSON.parse(evidenceJson),
        created_at: createdAt,
      };
      this.alerts.push(alert);
      return { rows: [alert] as unknown as T[], rowCount: 1 };
    }

    if (sql.startsWith('INSERT INTO platform.incidents')) {
      const [projectId, fingerprint, title, severity, affectedServices, seenAtIso] = params as [
        string,
        string,
        string,
        IncidentRecord['severity'],
        string[],
        string,
      ];
      const active = this.incidents.find(
        (i) =>
          i.project_id === projectId &&
          i.fingerprint === fingerprint &&
          i.state !== 'RESOLVED' &&
          i.state !== 'DISMISSED',
      );
      if (active) {
        active.occurrence_count += 1;
        if (Date.parse(seenAtIso) > Date.parse(active.last_seen_at)) {
          active.last_seen_at = seenAtIso;
        }
        active.version += 1;
        return { rows: [{ ...active, is_new: false }] as unknown as T[], rowCount: 1 };
      }
      const created: IncidentRecord = {
        id: crypto.randomUUID(),
        project_id: projectId,
        fingerprint,
        title,
        state: 'OPEN',
        severity,
        origin: 'detector',
        affected_services: affectedServices,
        occurrence_count: 1,
        version: 1,
        opened_at: seenAtIso,
        last_seen_at: seenAtIso,
        resolved_at: null,
      };
      this.incidents.push(created);
      return { rows: [{ ...created, is_new: true }] as unknown as T[], rowCount: 1 };
    }

    if (sql.startsWith('INSERT INTO platform.incident_alerts')) {
      const [projectId, incidentId, alertId] = params as [string, string, string];
      const exists = this.incidentAlerts.some(
        (ia) => ia.incident_id === incidentId && ia.alert_id === alertId,
      );
      if (!exists) {
        this.incidentAlerts.push({ project_id: projectId, incident_id: incidentId, alert_id: alertId });
      }
      return { rows: [], rowCount: exists ? 0 : 1 };
    }

    if (sql.startsWith('SELECT active_revision_id FROM platform.knowledge_sources')) {
      const [projectId] = params as [string];
      const rows = this.knowledgeSources
        .filter((k) => k.project_id === projectId && k.status === 'active' && k.active_revision_id)
        .map((k) => ({ active_revision_id: k.active_revision_id! }));
      return { rows: rows as unknown as T[], rowCount: rows.length };
    }

    if (sql.startsWith('INSERT INTO platform.investigations')) {
      const [id, projectId, incidentId, configHash, inputWindowJson, pinnedJson, providerMode] =
        params as [string, string, string, string, string, string, 'fixture' | 'openai'];
      const exists = this.investigations.some(
        (inv) => inv.incident_id === incidentId && inv.attempt === 1,
      );
      if (exists) {
        return { rows: [], rowCount: 0 };
      }
      const inv: InvestigationRecord = {
        id,
        project_id: projectId,
        incident_id: incidentId,
        attempt: 1,
        state: 'QUEUED',
        config_hash: configHash,
        input_window: JSON.parse(inputWindowJson),
        pinned_revisions: JSON.parse(pinnedJson),
        provider_mode: providerMode,
      };
      this.investigations.push(inv);
      return { rows: [inv] as unknown as T[], rowCount: 1 };
    }

    if (sql.startsWith('INSERT INTO platform.outbox')) {
      const [projectId, correlationId, payloadJson] = params as [string, string, string];
      this.outbox.push({
        id: crypto.randomUUID(),
        event_type: 'investigation.execute',
        project_id: projectId,
        correlation_id: correlationId,
        payload: JSON.parse(payloadJson),
      });
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes('FROM platform.incidents') && sql.includes('ANY(affected_services)')) {
      const [projectId, serviceSlug] = params as [string, string];
      const rows = this.incidents.filter(
        (i) =>
          i.project_id === projectId &&
          i.state !== 'RESOLVED' &&
          i.state !== 'DISMISSED' &&
          i.affected_services.includes(serviceSlug),
      );
      return { rows: rows as unknown as T[], rowCount: rows.length };
    }

    if (sql.startsWith('INSERT INTO platform.audit_events')) {
      const [projectId, action, resourceType, resourceId, metadataJson] = params as [
        string,
        string,
        string,
        string,
        string,
      ];
      this.auditEvents.push({
        id: crypto.randomUUID(),
        project_id: projectId,
        actor_type: 'worker',
        action,
        resource_type: resourceType,
        resource_id: resourceId,
        metadata: JSON.parse(metadataJson),
      });
      return { rows: [], rowCount: 1 };
    }

    if (sql.startsWith("UPDATE platform.investigations SET state = 'RUNNING'")) {
      const [invId] = params as [string];
      const inv = this.investigations.find((i) => i.id === invId);
      if (inv) {
        inv.state = 'RUNNING';
        inv.started_at = new Date().toISOString();
      }
      return { rows: [], rowCount: inv ? 1 : 0 };
    }

    if (sql.startsWith("UPDATE platform.incidents SET state = 'INVESTIGATING'")) {
      const [incId] = params as [string];
      const inc = this.incidents.find((i) => i.id === incId && i.state === 'OPEN');
      if (inc) {
        inc.state = 'INVESTIGATING';
        inc.version += 1;
      }
      return { rows: [], rowCount: inc ? 1 : 0 };
    }

    if (sql.startsWith('INSERT INTO platform.evidence')) {
      const [projectId, investigationId, localId, kind, sourceRef, sourceRevision, excerpt, contentHash] =
        params as [string, string, string, string, string, string | null, string, string];
      const exists = this.evidence.some(
        (e) => e.investigation_id === investigationId && e.local_id === localId,
      );
      if (!exists) {
        this.evidence.push({
          id: crypto.randomUUID(),
          project_id: projectId,
          investigation_id: investigationId,
          local_id: localId,
          kind,
          source_ref: sourceRef,
          source_revision: sourceRevision,
          excerpt,
          content_hash: contentHash,
        });
      }
      return { rows: [], rowCount: exists ? 0 : 1 };
    }

    if (sql.startsWith('INSERT INTO platform.findings')) {
      const [projectId, investigationId, outputJson, validationStatus] = params as [
        string,
        string,
        string,
        string,
      ];
      const existing = this.findings.find((f) => f.investigation_id === investigationId);
      if (existing) {
        existing.structured_output = JSON.parse(outputJson);
        existing.validation_status = validationStatus;
      } else {
        this.findings.push({
          id: crypto.randomUUID(),
          project_id: projectId,
          investigation_id: investigationId,
          structured_output: JSON.parse(outputJson),
          validation_status: validationStatus,
          validation_issues: [],
        });
      }
      return { rows: [], rowCount: 1 };
    }

    if (sql.startsWith('UPDATE platform.investigations SET state = $2')) {
      const [invId, state, modelId, promptVersion, providerMode, langfuseTraceId, latencyMs] =
        params as [string, InvestigationRecord['state'], string, string, 'fixture' | 'openai', string | null, number];
      const inv = this.investigations.find((i) => i.id === invId);
      if (inv) {
        inv.state = state;
        inv.model_id = modelId;
        inv.prompt_version = promptVersion;
        inv.provider_mode = providerMode;
        inv.langfuse_trace_id = langfuseTraceId;
        inv.latency_ms = latencyMs;
        inv.finished_at = new Date().toISOString();
      }
      return { rows: [], rowCount: inv ? 1 : 0 };
    }

    if (sql.startsWith('UPDATE platform.incidents SET state = $2')) {
      const [incId, state] = params as [string, IncidentRecord['state']];
      const inc = this.incidents.find(
        (i) => i.id === incId && (i.state === 'OPEN' || i.state === 'INVESTIGATING'),
      );
      if (inc) {
        inc.state = state;
        inc.version += 1;
      }
      return { rows: [], rowCount: inc ? 1 : 0 };
    }

    if (sql.startsWith("UPDATE platform.investigations SET state = 'FAILED'")) {
      const [invId, errorMessage, latencyMs] = params as [string, string, number];
      const inv = this.investigations.find((i) => i.id === invId);
      if (inv) {
        inv.state = 'FAILED';
        inv.error_message = errorMessage;
        inv.latency_ms = latencyMs;
        inv.finished_at = new Date().toISOString();
      }
      return { rows: [], rowCount: inv ? 1 : 0 };
    }

    if (sql.startsWith("UPDATE platform.incidents SET state = 'INVESTIGATION_FAILED'")) {
      const [incId] = params as [string];
      const inc = this.incidents.find(
        (i) => i.id === incId && (i.state === 'OPEN' || i.state === 'INVESTIGATING'),
      );
      if (inc) {
        inc.state = 'INVESTIGATION_FAILED';
        inc.version += 1;
      }
      return { rows: [], rowCount: inc ? 1 : 0 };
    }

    if (sql.startsWith('SELECT 1 FROM platform.detector_windows')) {
      const [projectId, service, since] = params as [string, string, string];
      const rows = this.detectorWindows.filter(
        (w) =>
          w.project_id === projectId &&
          w.result === 'breached' &&
          Date.parse(w.window_start) >= Date.parse(since) &&
          w.scope_key.split(':').slice(1).includes(service),
      );
      return { rows: rows as unknown as T[], rowCount: rows.length };
    }

    if (sql.startsWith('SELECT 1 FROM platform.audit_events')) {
      const [projectId, incidentId, since] = params as [string, string, string];
      const rows = this.auditEvents.filter(
        (a) =>
          a.project_id === projectId &&
          a.resource_id === incidentId &&
          a.action === 'incident.recovery_observed' &&
          Date.parse(String(a.metadata.window_end)) >= Date.parse(since),
      );
      return { rows: rows as unknown as T[], rowCount: rows.length };
    }

    // Grouping, infrastructure events and silence need real joins; test/database covers them on PostgreSQL.
    if (/holds_alert|FROM platform\.infra_events|^SELECT environment, service_slug FROM platform\.telemetry_events/.test(sql)) {
      return { rows: [], rowCount: 0 };
    }

    // This suite covers log-based detection; spans are covered on PostgreSQL in test/database.
    if (sql.includes('FROM platform.trace_spans')) {
      return { rows: [], rowCount: 0 };
    }

    throw new Error(`Unhandled SQL in InMemoryDetectionDb: ${sql}`);
  }
}

function makeHttpEvents(params: {
  projectId: string;
  service: string;
  environment?: string;
  windowStartIso: string;
  total: number;
  errors: number;
}): TelemetryEventRecord[] {
  const baseMs = Date.parse(params.windowStartIso);
  const events: TelemetryEventRecord[] = [];
  for (let i = 0; i < params.total; i += 1) {
    const isErr = i < params.errors;
    events.push({
      project_id: params.projectId,
      event_id: `${params.service}-${params.windowStartIso}-${i}`,
      service_slug: params.service,
      environment: params.environment ?? 'simulation',
      event_time: new Date(baseMs + i * 500).toISOString(),
      severity: isErr ? 'ERROR' : 'INFO',
      message: isErr ? 'HTTP 503 payment unavailable' : 'HTTP 200 ok',
      request_id: `req-${params.windowStartIso}-${i}`,
      attributes: {
        status_code: isErr ? 503 : 200,
        latency_ms: isErr ? 350 : 25,
      },
    });
  }
  return events;
}

describe('Deterministic Anomaly Detection & Incident Dispatch (T02/T03)', () => {
  const projectId = '11111111-1111-4111-8111-111111111111';
  const baseTime = Date.parse('2026-12-24T10:00:00.000Z');
  const w0 = getWindowBounds(baseTime);
  const w1 = getWindowBounds(baseTime + 30_000);
  const w2 = getWindowBounds(baseTime + 60_000);
  const w3 = getWindowBounds(baseTime + 90_000);
  const w4 = getWindowBounds(baseTime + 120_000);

  let db: InMemoryDetectionDb;
  let repo: DetectionRepository;
  let service: DetectionService;
  let handler: InvestigationHandler;

  beforeEach(() => {
    db = new InMemoryDetectionDb();
    repo = new DetectionRepository(db);
    service = new DetectionService(repo);
    handler = new InvestigationHandler(repo);
  });

  it('counts a request once although it logs both its failure and its completion', () => {
    const line = (span: string, n: number, status: number) => ({
      ...makeHttpEvents({ projectId, service: 'orders', windowStartIso: w0.windowStartIso, total: 1, errors: 0 })[0]!,
      event_id: `${span}-${n}`,
      span_id: span,
      attributes: { status_code: status, duration_ms: 40 },
    });
    const events = Array.from({ length: 40 }, (_, i) => (i < 4 ? [line(`s${i}`, 0, 503), line(`s${i}`, 1, 503)] : [line(`s${i}`, 0, 200)])).flat();
    const window = evaluateErrorRateWindow({
      projectId, environment: 'simulation', serviceSlug: 'orders', ...w0, events, previousWindow: null,
    });
    expect(window.metrics).toMatchObject({ request_count: 40, error_count: 4, error_ratio: 0.1, p95_latency_ms: 40 });
  });

  it('demands a larger latency jump while a service has little history', () => {
    const healthy = (p95: number, requests = 100) =>
      ({ result: 'healthy', metrics: { request_count: requests, error_count: 0, error_ratio: 0, p95_latency_ms: p95 } }) as DetectorWindowRecord;
    expect(latencyThreshold([])).toBe(1000);
    expect(latencyThreshold([healthy(5, 4)])).toBe(1000);
    expect(latencyThreshold([healthy(1)])).toBe(200);
    expect(latencyThreshold([healthy(30)])).toBe(450);
    expect(latencyThreshold([healthy(60), healthy(60), healthy(60)])).toBe(300);
    expect(latencyThreshold([healthy(400), healthy(400), healthy(400)])).toBe(1000);
  });

  it('T02: healthy baseline creates no incident', async () => {
    db.telemetryEvents.push(
      ...makeHttpEvents({ projectId, service: 'payment', windowStartIso: w0.windowStartIso, total: 25, errors: 1 }),
      ...makeHttpEvents({ projectId, service: 'payment', windowStartIso: w1.windowStartIso, total: 30, errors: 0 }),
    );

    const out0 = await service.evaluateWindowFromDb({
      projectId,
      windowStartIso: w0.windowStartIso,
      nowMs: w0.windowEndMs + 10_000,
    });
    const out1 = await service.evaluateWindowFromDb({
      projectId,
      windowStartIso: w1.windowStartIso,
      nowMs: w1.windowEndMs + 10_000,
    });

    expect(out0.windowsPersisted).toBe(2);
    expect(out1.windowsPersisted).toBe(2);
    expect(db.detectorWindows.every((w) => w.result === 'healthy')).toBe(true);
    expect(db.alerts).toHaveLength(0);
    expect(db.incidents).toHaveLength(0);
    expect(db.outbox).toHaveLength(0);
  });

  it('suppresses low-volume (< 20 requests) as insufficient_sample and enforces 10s grace', async () => {
    db.telemetryEvents.push(
      ...makeHttpEvents({ projectId, service: 'payment', windowStartIso: w0.windowStartIso, total: 10, errors: 8 }),
    );

    // Before 10s grace period -> not evaluated
    const tooEarly = await service.evaluateWindowFromDb({
      projectId,
      windowStartIso: w0.windowStartIso,
      nowMs: w0.windowEndMs + 5_000,
    });
    expect(tooEarly.windowsPersisted).toBe(0);

    // After 10s grace period -> insufficient_sample, no alert
    const afterGrace = await service.evaluateWindowFromDb({
      projectId,
      windowStartIso: w0.windowStartIso,
      nowMs: w0.windowEndMs + 10_000,
    });
    expect(afterGrace.windowsPersisted).toBe(2);
    expect(db.detectorWindows[0]?.result).toBe('insufficient_sample');
    expect(db.alerts).toHaveLength(0);
    expect(db.incidents).toHaveLength(0);
  });

  it('T03: brief transient (< 2 consecutive windows) creates no incident', async () => {
    db.telemetryEvents.push(
      ...makeHttpEvents({ projectId, service: 'payment', windowStartIso: w0.windowStartIso, total: 25, errors: 10 }),
      ...makeHttpEvents({ projectId, service: 'payment', windowStartIso: w1.windowStartIso, total: 25, errors: 0 }),
    );

    await service.evaluateWindowFromDb({
      projectId,
      windowStartIso: w0.windowStartIso,
      nowMs: w0.windowEndMs + 10_000,
    });
    await service.evaluateWindowFromDb({
      projectId,
      windowStartIso: w1.windowStartIso,
      nowMs: w1.windowEndMs + 10_000,
    });

    expect(db.detectorWindows).toHaveLength(4);
    expect(db.detectorWindows.every((w) => w.result === 'healthy')).toBe(true);
    expect(db.alerts).toHaveLength(0);
    expect(db.incidents).toHaveLength(0);
  });

  it('S02: sustained latency degradation (>= 1000ms p95 for 2 consecutive windows) opens incident', async () => {
    const slowEvents = (winStart: string) =>
      makeHttpEvents({ projectId, service: 'inventory', windowStartIso: winStart, total: 25, errors: 0 }).map(
        (evt) => ({ ...evt, attributes: { ...evt.attributes, latency_ms: 1500 } }),
      );
    db.telemetryEvents.push(...slowEvents(w0.windowStartIso), ...slowEvents(w1.windowStartIso));

    const out0 = await service.evaluateWindowFromDb({
      projectId,
      windowStartIso: w0.windowStartIso,
      nowMs: w0.windowEndMs + 10_000,
    });
    const out1 = await service.evaluateWindowFromDb({
      projectId,
      windowStartIso: w1.windowStartIso,
      nowMs: w1.windowEndMs + 10_000,
    });

    expect(out0.incidentsOpened).toBe(0);
    expect(out1.incidentsOpened).toBe(1);
    expect(db.incidents[0]?.affected_services).toEqual(['inventory']);
  });

  it('T03: sustained payment outage creates exactly 1 incident, deduplicates repeated alerts, and records recovery observation without auto-resolving', async () => {
    // 2 consecutive breached windows + 1 more breached window + 3 healthy recovery windows
    db.telemetryEvents.push(
      ...makeHttpEvents({ projectId, service: 'payment', windowStartIso: w0.windowStartIso, total: 25, errors: 5 }),
      ...makeHttpEvents({ projectId, service: 'payment', windowStartIso: w1.windowStartIso, total: 25, errors: 6 }),
      ...makeHttpEvents({ projectId, service: 'payment', windowStartIso: w2.windowStartIso, total: 25, errors: 7 }),
    );

    const out0 = await service.evaluateWindowFromDb({
      projectId,
      windowStartIso: w0.windowStartIso,
      nowMs: w0.windowEndMs + 10_000,
    });
    expect(out0.incidentsOpened).toBe(0);

    const out1 = await service.evaluateWindowFromDb({
      projectId,
      windowStartIso: w1.windowStartIso,
      nowMs: w1.windowEndMs + 10_000,
    });
    expect(out1.alertsCreated).toBe(1);
    expect(out1.incidentsOpened).toBe(1);
    expect(out1.investigationsQueued).toBe(1);
    expect(db.incidents).toHaveLength(1);
    expect(db.incidents[0]?.occurrence_count).toBe(1);
    expect(db.investigations).toHaveLength(1);
    expect(db.investigations[0]?.attempt).toBe(1);
    expect(db.investigations[0]?.state).toBe('QUEUED');
    expect(db.outbox).toHaveLength(1);
    expect(db.outbox[0]?.event_type).toBe('investigation.execute');

    // Duplicate re-evaluation of w1 should not create a duplicate alert or increment occurrence_count
    const out1Dup = await service.evaluateWindowFromDb({
      projectId,
      windowStartIso: w1.windowStartIso,
      nowMs: w1.windowEndMs + 10_000,
    });
    expect(out1Dup.alertsCreated).toBe(0);
    expect(db.incidents[0]?.occurrence_count).toBe(1);

    // 3rd consecutive breached window updates existing active incident instead of creating a duplicate
    const out2 = await service.evaluateWindowFromDb({
      projectId,
      windowStartIso: w2.windowStartIso,
      nowMs: w2.windowEndMs + 10_000,
    });
    expect(out2.alertsCreated).toBe(1);
    expect(out2.incidentsOpened).toBe(0);
    expect(out2.incidentsUpdated).toBe(1);
    expect(db.incidents).toHaveLength(1);
    expect(db.incidents[0]?.occurrence_count).toBe(2);
    expect(db.incidents[0]?.last_seen_at).toBe(w2.windowEndIso);
    expect(db.incidentAlerts).toHaveLength(2);

    // 3 consecutive healthy windows (< 3% error ratio) record recovery observation without auto-resolving
    const w5 = getWindowBounds(baseTime + 150_000);
    db.telemetryEvents.push(
      ...makeHttpEvents({ projectId, service: 'payment', windowStartIso: w3.windowStartIso, total: 40, errors: 0 }),
      ...makeHttpEvents({ projectId, service: 'payment', windowStartIso: w4.windowStartIso, total: 40, errors: 1 }),
      ...makeHttpEvents({ projectId, service: 'payment', windowStartIso: w5.windowStartIso, total: 40, errors: 0 }),
    );

    await service.evaluateWindowFromDb({ projectId, windowStartIso: w3.windowStartIso, nowMs: w3.windowEndMs + 10_000 });
    await service.evaluateWindowFromDb({ projectId, windowStartIso: w4.windowStartIso, nowMs: w4.windowEndMs + 10_000 });
    const out5 = await service.evaluateWindowFromDb({ projectId, windowStartIso: w5.windowStartIso, nowMs: w5.windowEndMs + 10_000 });

    expect(out5.recoveryObservationsRecorded).toBe(1);
    expect(db.auditEvents.some((a) => a.action === 'incident.recovery_observed')).toBe(true);
    expect(db.incidents[0]?.state).toBe('OPEN');
    expect(db.incidents[0]?.resolved_at).toBeNull();
  });

  it('triggers dependency_unavailable on >= 5 unique failing requests in 30s and deduplicates per request', async () => {
    // 6 events sharing only 3 request_ids -> should NOT breach
    for (let i = 0; i < 6; i += 1) {
      db.telemetryEvents.push({
        project_id: projectId,
        event_id: `dep-low-${i}`,
        service_slug: 'order',
        environment: 'simulation',
        event_time: new Date(w0.windowStartMs + i * 1000).toISOString(),
        severity: 'ERROR',
        message: 'Payment dependency call failed',
        request_id: `req-${i % 3}`,
        attributes: { dependency: 'payment', status_code: 503 },
      });
    }

    const lowOut = await service.evaluateWindowFromDb({
      projectId,
      windowStartIso: w0.windowStartIso,
      nowMs: w0.windowEndMs + 10_000,
    });
    expect(lowOut.incidentsOpened).toBe(0);

    // 5 unique request_ids failing in w1 -> should breach
    for (let i = 0; i < 5; i += 1) {
      db.telemetryEvents.push({
        project_id: projectId,
        event_id: `dep-high-${i}`,
        service_slug: 'order',
        environment: 'simulation',
        event_time: new Date(w1.windowStartMs + i * 1000).toISOString(),
        severity: 'ERROR',
        message: 'Payment dependency call failed',
        request_id: `unique-req-${i}`,
        attributes: { dependency: 'payment', status_code: 503 },
      });
    }

    const highOut = await service.evaluateWindowFromDb({
      projectId,
      windowStartIso: w1.windowStartIso,
      nowMs: w1.windowEndMs + 10_000,
    });
    expect(highOut.alertsCreated).toBe(1);
    expect(highOut.incidentsOpened).toBe(1);
    expect(db.incidents[0]?.affected_services).toEqual(['order', 'payment']);

    const expectedFp = computeIncidentFingerprint({
      projectId,
      environment: 'simulation',
      target: 'payment',
      signature: 'dependency_unavailable:payment',
      ruleId: 'dependency_unavailable',
    });
    expect(db.incidents[0]?.fingerprint).toBe(expectedFp);
  });

  it('dispatches investigation.execute with HS256 JWT to AI Engine and persists evidence, findings, and REVIEW_REQUIRED state', async () => {
    const jwtSecret = 'test-internal-jwt-secret-32-chars-min';
    process.env.INTERNAL_SERVICE_JWT_SECRET = jwtSecret;
    process.env.AI_PROVIDER = 'fixture';

    let receivedAuth = '';
    const server = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/internal/v1/investigations/execute') {
        receivedAuth = req.headers.authorization ?? '';
        let body = '';
        req.on('data', (chunk) => {
          body += chunk;
        });
        req.on('end', () => {
          const parsed = JSON.parse(body) as { incident_id: string; run_id: string };
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              schema_version: 1,
              incident_id: parsed.incident_id,
              run_id: parsed.run_id,
              status: 'review_required',
              observations: [
                {
                  statement: 'Payment service returned 503 across consecutive 30s windows.',
                  evidence_ids: ['E1'],
                },
              ],
              hypotheses: [
                {
                  rank: 1,
                  cause_category: 'dependency_failure',
                  affected_service: 'payment',
                  summary: 'Downstream payment authorization is returning HTTP 503.',
                  supporting_evidence: ['E1'],
                  contradicting_evidence: [],
                  confidence: 'high',
                  limitations: 'Fixture mode investigation.',
                  verification_steps: ['Check payment service health and fault state.'],
                },
              ],
              recommended_actions: [
                {
                  action: 'Inspect payment service error logs and clear transient fault.',
                  requires_review: true,
                },
              ],
              limitations: ['Fixture provider output'],
              model: {
                id: 'fixture-v1',
                prompt_version: 'v1',
                provider_mode: 'fixture',
                langfuse_trace_id: null,
              },
              evidence_registry: [
                {
                  local_id: 'E1',
                  kind: 'detector_window',
                  source_ref: 'detector_windows/w1',
                  source_revision: null,
                  excerpt: 'error_ratio=0.24 over 25 requests',
                  content_hash: 'sha256:abcdef1234567890',
                },
              ],
            }),
          );
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    process.env.AI_ENGINE_URL = `http://127.0.0.1:${addr.port}`;

    try {
      db.telemetryEvents.push(
        ...makeHttpEvents({ projectId, service: 'payment', windowStartIso: w0.windowStartIso, total: 25, errors: 5 }),
        ...makeHttpEvents({ projectId, service: 'payment', windowStartIso: w1.windowStartIso, total: 25, errors: 6 }),
      );
      await service.evaluateWindowFromDb({ projectId, windowStartIso: w0.windowStartIso, nowMs: w0.windowEndMs + 10_000 });
      await service.evaluateWindowFromDb({ projectId, windowStartIso: w1.windowStartIso, nowMs: w1.windowEndMs + 10_000 });

      const outboxItem = db.outbox[0]!;
      const jobPayload = outboxItem.payload.payload as InvestigationExecuteJobPayload;
      const execResult = await handler.execute(jobPayload);

      expect(execResult.investigationState).toBe('SUCCEEDED');
      expect(execResult.incidentState).toBe('REVIEW_REQUIRED');
      expect(db.incidents[0]?.state).toBe('REVIEW_REQUIRED');
      expect(db.investigations[0]?.state).toBe('SUCCEEDED');
      expect(db.evidence).toHaveLength(1);
      expect(db.evidence[0]?.local_id).toBe('E1');
      expect(db.findings).toHaveLength(1);
      expect(db.findings[0]?.validation_status).toBe('valid');

      expect(receivedAuth.startsWith('Bearer ')).toBe(true);
      const token = receivedAuth.slice('Bearer '.length);
      const decoded = jwt.verify(token, jwtSecret, { algorithms: ['HS256'] }) as jwt.JwtPayload;
      expect(decoded.aud).toBe('ai-engine');
      expect(decoded.role).toBe('internal_service');
      expect(decoded.scope).toBe('investigations:execute');
    } finally {
      server.close();
    }
  });

  it('transitions investigation to FAILED and incident to INVESTIGATION_FAILED when AI Engine fails', async () => {
    process.env.INTERNAL_SERVICE_JWT_SECRET = 'test-internal-jwt-secret-32-chars-min';
    process.env.AI_PROVIDER = 'fixture';

    const server = http.createServer((_req, res) => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'internal failure' }));
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    process.env.AI_ENGINE_URL = `http://127.0.0.1:${addr.port}`;

    try {
      db.telemetryEvents.push(
        ...makeHttpEvents({ projectId, service: 'payment', windowStartIso: w0.windowStartIso, total: 25, errors: 5 }),
        ...makeHttpEvents({ projectId, service: 'payment', windowStartIso: w1.windowStartIso, total: 25, errors: 6 }),
      );
      await service.evaluateWindowFromDb({ projectId, windowStartIso: w0.windowStartIso, nowMs: w0.windowEndMs + 10_000 });
      await service.evaluateWindowFromDb({ projectId, windowStartIso: w1.windowStartIso, nowMs: w1.windowEndMs + 10_000 });

      const jobPayload = db.outbox[0]!.payload.payload as InvestigationExecuteJobPayload;
      const execResult = await handler.execute(jobPayload);

      expect(execResult.investigationState).toBe('FAILED');
      expect(execResult.incidentState).toBe('INVESTIGATION_FAILED');
      expect(db.incidents[0]?.state).toBe('INVESTIGATION_FAILED');
      expect(db.investigations[0]?.state).toBe('FAILED');
      expect(db.investigations[0]?.error_message).toContain('HTTP 500');
    } finally {
      server.close();
    }
  });
});
