import * as crypto from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { DetectionContractValidators } from './detection.contracts';
import { DetectionRepository } from './detection.repository';
import {
  computeIncidentFingerprint,
  DEPENDENCY_RULE_ID,
  deriveAlertSeverity,
  ERROR_RATE_RULE_ID,
  ERROR_RATE_RULE_VERSION,
  evaluateDependencyWindow,
  evaluateErrorRateWindow,
  evaluateLatencyWindow,
  extractDependencyName,
  getWindowBounds,
  isDependencyFailureEvent,
  isRecoveryObserved,
  isWindowFinalized,
  LATENCY_RULE_ID,
  LATENCY_RULE_VERSION,
  LATE_EVENT_GRACE_MS,
  RECOVERY_CONSECUTIVE_WINDOWS,
  WINDOW_DURATION_MS,
} from './detection.rules';
import type {
  AlertRecord,
  DetectionEvaluationOutcome,
  DetectorWindowRecord,
  TelemetryEventRecord,
} from './detection.types';

@Injectable()
export class DetectionService {
  private readonly validators = new DetectionContractValidators();

  constructor(private readonly repo: DetectionRepository) {}

  async evaluateWindowFromDb(params: {
    projectId: string;
    windowStartIso: string;
    nowMs?: number;
    graceMs?: number;
  }): Promise<DetectionEvaluationOutcome> {
    const bounds = getWindowBounds(params.windowStartIso);
    const nowMs = params.nowMs ?? Date.now();
    const graceMs = params.graceMs ?? LATE_EVENT_GRACE_MS;

    if (!isWindowFinalized(bounds.windowEndIso, nowMs, graceMs)) {
      return {
        windowsPersisted: 0,
        alertsCreated: 0,
        incidentsOpened: 0,
        incidentsUpdated: 0,
        investigationsQueued: 0,
        recoveryObservationsRecorded: 0,
      };
    }

    const events = await this.repo.fetchTelemetryEventsInRange(
      params.projectId,
      bounds.windowStartIso,
      bounds.windowEndIso,
    );

    return this.evaluateWindowEvents({
      projectId: params.projectId,
      windowStartIso: bounds.windowStartIso,
      windowEndIso: bounds.windowEndIso,
      events,
      nowMs,
      graceMs,
    });
  }

  async evaluateWindowEvents(params: {
    projectId: string;
    windowStartIso: string;
    windowEndIso: string;
    events: TelemetryEventRecord[];
    nowMs?: number;
    graceMs?: number;
  }): Promise<DetectionEvaluationOutcome> {
    const nowMs = params.nowMs ?? Date.now();
    const graceMs = params.graceMs ?? LATE_EVENT_GRACE_MS;

    if (!isWindowFinalized(params.windowEndIso, nowMs, graceMs)) {
      return {
        windowsPersisted: 0,
        alertsCreated: 0,
        incidentsOpened: 0,
        incidentsUpdated: 0,
        investigationsQueued: 0,
        recoveryObservationsRecorded: 0,
      };
    }

    const outcome: DetectionEvaluationOutcome = {
      windowsPersisted: 0,
      alertsCreated: 0,
      incidentsOpened: 0,
      incidentsUpdated: 0,
      investigationsQueued: 0,
      recoveryObservationsRecorded: 0,
    };

    const byService = new Map<string, TelemetryEventRecord[]>();
    const byDependency = new Map<string, TelemetryEventRecord[]>();

    for (const event of params.events) {
      if (event.project_id !== params.projectId) {
        continue;
      }
      const svcKey = `${event.environment}|${event.service_slug}`;
      const list = byService.get(svcKey) ?? [];
      list.push(event);
      byService.set(svcKey, list);

      const dep = extractDependencyName(event.attributes);
      if (dep && isDependencyFailureEvent(event)) {
        const depKey = `${event.environment}|${event.service_slug}|${dep}`;
        const depList = byDependency.get(depKey) ?? [];
        depList.push(event);
        byDependency.set(depKey, depList);
      }
    }

    const prevWindowStartIso = new Date(
      Date.parse(params.windowStartIso) - WINDOW_DURATION_MS,
    ).toISOString();

    for (const [svcKey, svcEvents] of byService.entries()) {
      const [environment, serviceSlug] = svcKey.split('|') as [string, string];
      const scopeKey = `${environment}:${serviceSlug}`;

      const prevWindow = await this.repo.getDetectorWindow(
        params.projectId,
        ERROR_RATE_RULE_ID,
        ERROR_RATE_RULE_VERSION,
        scopeKey,
        prevWindowStartIso,
      );

      const evaluated = evaluateErrorRateWindow({
        projectId: params.projectId,
        environment,
        serviceSlug,
        windowStartIso: params.windowStartIso,
        windowEndIso: params.windowEndIso,
        events: svcEvents,
        previousWindow: prevWindow,
      });

      this.validators.assertValid(
        this.validators.validateDetectorWindow,
        evaluated,
        'DetectorWindow(error_rate_5xx)',
      );

      await this.persistAndDispatch(
        {
          window: evaluated,
          environment,
          target: serviceSlug,
          affectedServices: [serviceSlug],
          signature: 'http_5xx_error_rate',
          title: `High 5xx error rate on ${serviceSlug} (${environment})`,
        },
        outcome,
      );

      const prevLatencyWindow = await this.repo.getDetectorWindow(
        params.projectId,
        LATENCY_RULE_ID,
        LATENCY_RULE_VERSION,
        scopeKey,
        prevWindowStartIso,
      );

      const evaluatedLatency = evaluateLatencyWindow({
        projectId: params.projectId,
        environment,
        serviceSlug,
        windowStartIso: params.windowStartIso,
        windowEndIso: params.windowEndIso,
        events: svcEvents,
        previousWindow: prevLatencyWindow,
      });

      this.validators.assertValid(
        this.validators.validateDetectorWindow,
        evaluatedLatency,
        'DetectorWindow(latency_degradation)',
      );

      await this.persistAndDispatch(
        {
          window: evaluatedLatency,
          environment,
          target: serviceSlug,
          affectedServices: [serviceSlug],
          signature: 'p95_latency_degradation',
          title: `High p95 latency on ${serviceSlug} (${environment})`,
        },
        outcome,
      );

      if (evaluated.result === 'healthy') {
        const recent = await this.repo.listRecentDetectorWindows(
          params.projectId,
          ERROR_RATE_RULE_ID,
          ERROR_RATE_RULE_VERSION,
          scopeKey,
          RECOVERY_CONSECUTIVE_WINDOWS,
        );
        if (isRecoveryObserved(recent)) {
          const activeIncidents = await this.repo.findActiveIncidentsForService(
            params.projectId,
            serviceSlug,
          );
          if (activeIncidents.length > 0) {
            await this.repo.withTransaction(async (client) => {
              for (const incident of activeIncidents) {
                await this.repo.recordAuditEvent(client, {
                  projectId: params.projectId,
                  action: 'incident.recovery_observed',
                  resourceType: 'incident',
                  resourceId: incident.id,
                  metadata: {
                    scope_key: scopeKey,
                    window_start: params.windowStartIso,
                    window_end: params.windowEndIso,
                    consecutive_healthy_windows: RECOVERY_CONSECUTIVE_WINDOWS,
                    error_ratios: recent.map((w) => w.metrics.error_ratio),
                    auto_resolved: false,
                  },
                });
                outcome.recoveryObservationsRecorded += 1;
              }
            });
          }
        }
      }
    }

    for (const [depKey, depEvents] of byDependency.entries()) {
      const [environment, serviceSlug, dependency] = depKey.split('|') as [string, string, string];

      const evaluated = evaluateDependencyWindow({
        projectId: params.projectId,
        environment,
        serviceSlug,
        dependency,
        windowStartIso: params.windowStartIso,
        windowEndIso: params.windowEndIso,
        events: depEvents,
      });

      this.validators.assertValid(
        this.validators.validateDetectorWindow,
        evaluated,
        'DetectorWindow(dependency_unavailable)',
      );

      await this.persistAndDispatch(
        {
          window: evaluated,
          environment,
          target: dependency,
          affectedServices: Array.from(new Set([serviceSlug, dependency])),
          signature: `${DEPENDENCY_RULE_ID}:${dependency}`,
          title: `Dependency ${dependency} unavailable from ${serviceSlug} (${environment})`,
        },
        outcome,
      );
    }

    return outcome;
  }

  private async persistAndDispatch(
    params: {
      window: DetectorWindowRecord;
      environment: string;
      target: string;
      affectedServices: string[];
      signature: string;
      title: string;
    },
    outcome: DetectionEvaluationOutcome,
  ): Promise<void> {
    const providerMode = process.env.AI_PROVIDER === 'openai' ? 'openai' : 'fixture';

    await this.repo.withTransaction(async (client) => {
      const persistedWindow = await this.repo.upsertDetectorWindow(client, params.window);
      outcome.windowsPersisted += 1;

      if (persistedWindow.result !== 'breached') {
        return;
      }

      const fingerprint = computeIncidentFingerprint({
        projectId: params.window.project_id,
        environment: params.environment,
        target: params.target,
        signature: params.signature,
        ruleId: params.window.rule_id,
      });

      const severity = deriveAlertSeverity(params.window);
      const alertKey = `${fingerprint}:${params.window.window_start}`;
      const alert: AlertRecord = {
        id: crypto.randomUUID(),
        project_id: params.window.project_id,
        detector_window_id: persistedWindow.id,
        alert_key: alertKey,
        fingerprint,
        severity,
        summary: `${params.title} [requests=${params.window.metrics.request_count}, errors=${params.window.metrics.error_count}]`.slice(
          0,
          512,
        ),
        evidence: {
          rule_id: params.window.rule_id,
          rule_version: params.window.rule_version,
          scope_key: params.window.scope_key,
          window_start: params.window.window_start,
          window_end: params.window.window_end,
          metrics: params.window.metrics,
        },
        created_at: params.window.window_end,
      };

      this.validators.assertValid(this.validators.validateAlert, alert, 'Alert');

      const insertedAlert = await this.repo.insertAlertIfNew(client, alert);
      if (!insertedAlert) {
        return;
      }
      outcome.alertsCreated += 1;

      const { incident, isNew } = await this.repo.upsertActiveIncident(client, {
        projectId: params.window.project_id,
        fingerprint,
        title: params.title.slice(0, 256),
        severity,
        affectedServices: params.affectedServices,
        seenAtIso: params.window.window_end,
      });

      await this.repo.linkIncidentAlert(
        client,
        params.window.project_id,
        incident.id,
        insertedAlert.id,
      );

      if (isNew) {
        outcome.incidentsOpened += 1;
        const pinnedRevisions = await this.repo.getActivePinnedRevisions(
          client,
          params.window.project_id,
        );
        const inputStartIso = new Date(
          Date.parse(params.window.window_start) - 5 * 60_000,
        ).toISOString();
        const investigationId = crypto.randomUUID();
        const createdInv = await this.repo.createInvestigationAndOutbox(client, {
          investigationId,
          projectId: params.window.project_id,
          incidentId: incident.id,
          alertId: insertedAlert.id,
          inputWindow: {
            start: inputStartIso,
            end: params.window.window_end,
          },
          pinnedRevisions,
          providerMode,
          occurredAtIso: params.window.window_end,
        });
        if (createdInv) {
          outcome.investigationsQueued += 1;
        }
      } else {
        outcome.incidentsUpdated += 1;
      }
    });
  }
}
