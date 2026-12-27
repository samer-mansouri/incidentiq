import { HttpStatus, Injectable } from '@nestjs/common';
import { ApiException } from '../common/api-exception';
import { DatabaseService } from '../database/database.service';

export type ReportFormat = 'json' | 'markdown';

export interface TimelineEntry {
  timestamp: string;
  event_type: string;
  summary: string;
  metadata?: Record<string, unknown>;
}

export interface IncidentReport {
  generated_at: string;
  incident: {
    id: string;
    project_id: string;
    fingerprint: string;
    title: string;
    state: string;
    severity: string;
    origin: string;
    affected_services: string[];
    occurrence_count: number;
    version: number;
    opened_at: string;
    last_seen_at: string;
    resolved_at: string | null;
  };
  timeline: TimelineEntry[];
  investigation: {
    id: string;
    attempt: number;
    state: string;
    model_id: string | null;
    prompt_version: string | null;
    provider_mode: string;
    langfuse_trace_id: string | null;
    token_usage: Record<string, unknown> | null;
    latency_ms: number | null;
    started_at: string | null;
    finished_at: string | null;
  } | null;
  observations: Array<{ statement: string; evidence_ids: string[] }>;
  hypotheses: Array<{
    rank: number;
    cause_category: string;
    affected_service: string;
    summary: string;
    supporting_evidence: string[];
    contradicting_evidence: string[];
    confidence: string;
    limitations: string;
    verification_steps: string[];
  }>;
  recommended_actions: Array<{ action: string; requires_review: boolean }>;
  limitations: string[];
  citations: Array<{
    local_id: string;
    kind: string;
    source_ref: string;
    source_revision: string | null;
    excerpt: string;
    content_hash: string;
  }>;
  reviews: Array<{
    id: string;
    investigation_id: string | null;
    actor_id: string;
    decision: string;
    revised_summary: string | null;
    reason: string;
    incident_version: number;
    created_at: string;
  }>;
  recovery_observations: {
    incident_state: string;
    resolved_at: string | null;
    total_recent_events: number;
    recent_error_events: number;
    latest_event_at: string | null;
    notes: string[];
  };
}

function recoverySummary(metadata: Record<string, unknown> | null): string {
  const windows = metadata?.['consecutive_healthy_windows'];
  return `Recovery observed by the detector${typeof windows === 'number' ? ` after ${windows} healthy windows in a row` : ''}`;
}

@Injectable()
export class ReportsService {
  constructor(private readonly db: DatabaseService) {}

  async generateReport(
    incidentId: string,
    projectId: string,
    format: ReportFormat,
  ): Promise<{ format: ReportFormat; data: IncidentReport | string }> {
    const incRes = await this.db.query<{
      id: string;
      project_id: string;
      fingerprint: string;
      title: string;
      state: string;
      severity: string;
      origin: string;
      affected_services: string[];
      occurrence_count: number;
      version: number;
      opened_at: string;
      last_seen_at: string;
      resolved_at: string | null;
    }>(
      `SELECT id, project_id, fingerprint, title, state, severity, origin,
              affected_services, occurrence_count, version, opened_at, last_seen_at, resolved_at
       FROM platform.incidents
       WHERE id = $1 AND project_id = $2
       LIMIT 1`,
      [incidentId, projectId],
    );
    const inc = incRes.rows[0];
    if (!inc) {
      throw new ApiException(
        HttpStatus.NOT_FOUND,
        'NOT_FOUND',
        'Incident not found',
      );
    }

    const alertsRes = await this.db.query<{
      id: string;
      severity: string;
      summary: string;
      created_at: string;
    }>(
      `SELECT a.id, a.severity, a.summary, a.created_at
       FROM platform.alerts a
       JOIN platform.incident_alerts ia
         ON ia.alert_id = a.id AND ia.project_id = a.project_id
       WHERE ia.incident_id = $1 AND ia.project_id = $2
       ORDER BY a.created_at ASC`,
      [incidentId, projectId],
    );

    const invRes = await this.db.query<{
      id: string;
      attempt: number;
      state: string;
      model_id: string | null;
      prompt_version: string | null;
      provider_mode: string;
      langfuse_trace_id: string | null;
      token_usage: Record<string, unknown> | null;
      latency_ms: number | null;
      started_at: string | null;
      finished_at: string | null;
      created_at: string;
    }>(
      `SELECT id, attempt, state, model_id, prompt_version, provider_mode,
              langfuse_trace_id, token_usage, latency_ms, started_at, finished_at, created_at
       FROM platform.investigations
       WHERE incident_id = $1 AND project_id = $2
       ORDER BY attempt DESC, created_at DESC`,
      [incidentId, projectId],
    );

    const latestInv = invRes.rows[0] ?? null;

    let structuredOutput: Record<string, unknown> = {};
    let citations: IncidentReport['citations'] = [];

    if (latestInv) {
      const findingRes = await this.db.query<{
        structured_output: Record<string, unknown>;
      }>(
        `SELECT structured_output
         FROM platform.findings
         WHERE investigation_id = $1 AND project_id = $2
         LIMIT 1`,
        [latestInv.id, projectId],
      );
      if (findingRes.rows[0]?.structured_output) {
        structuredOutput = findingRes.rows[0].structured_output;
      }

      const evRes = await this.db.query<{
        local_id: string;
        kind: string;
        source_ref: string;
        source_revision: string | null;
        excerpt: string;
        content_hash: string;
      }>(
        `SELECT local_id, kind, source_ref, source_revision, excerpt, content_hash
         FROM platform.evidence
         WHERE investigation_id = $1 AND project_id = $2
         ORDER BY local_id ASC`,
        [latestInv.id, projectId],
      );
      citations = evRes.rows.map((e) => ({
        local_id: e.local_id,
        kind: e.kind,
        source_ref: e.source_ref,
        source_revision: e.source_revision ?? null,
        excerpt: e.excerpt,
        content_hash: e.content_hash,
      }));
    }

    const reviewsRes = await this.db.query<{
      id: string;
      investigation_id: string | null;
      actor_id: string;
      decision: string;
      revised_summary: string | null;
      reason: string;
      incident_version: number;
      created_at: string;
    }>(
      `SELECT id, investigation_id, actor_id, decision, revised_summary, reason, incident_version, created_at
       FROM platform.reviews
       WHERE incident_id = $1 AND project_id = $2
       ORDER BY created_at DESC`,
      [incidentId, projectId],
    );

    const telemetryRes = await this.db.query<{
      severity: string;
      event_time: string;
      service_slug: string;
    }>(
      `SELECT severity, event_time, service_slug
       FROM platform.telemetry_events
       WHERE project_id = $1
         AND event_time >= $2::timestamptz
       ORDER BY event_time DESC
       LIMIT 50`,
      [projectId, inc.opened_at],
    );

    const auditRes = await this.db.query<{
      action: string;
      actor_type: string;
      metadata: Record<string, unknown>;
      created_at: string;
    }>(
      `SELECT action, actor_type, metadata, created_at
       FROM platform.audit_events
       WHERE project_id = $1 AND resource_id = $2
       ORDER BY created_at ASC`,
      [projectId, incidentId],
    );

    const timeline: TimelineEntry[] = [
      {
        timestamp: new Date(inc.opened_at).toISOString(),
        event_type: 'incident.opened',
        summary: `Incident opened (${inc.origin}, severity=${inc.severity}): ${inc.title}`,
      },
    ];

    for (const alert of alertsRes.rows) {
      timeline.push({
        timestamp: new Date(alert.created_at).toISOString(),
        event_type: 'alert.linked',
        summary: `Alert [${alert.severity}]: ${alert.summary}`,
        metadata: { alert_id: alert.id },
      });
    }

    for (const inv of invRes.rows) {
      timeline.push({
        timestamp: new Date(inv.created_at).toISOString(),
        event_type: 'investigation.queued',
        summary: `Investigation attempt #${inv.attempt} queued (${inv.provider_mode})`,
        metadata: { investigation_id: inv.id },
      });
      if (inv.started_at) {
        timeline.push({
          timestamp: new Date(inv.started_at).toISOString(),
          event_type: 'investigation.started',
          summary: `Investigation attempt #${inv.attempt} started`,
          metadata: { investigation_id: inv.id },
        });
      }
      if (inv.finished_at) {
        timeline.push({
          timestamp: new Date(inv.finished_at).toISOString(),
          event_type: `investigation.${inv.state.toLowerCase()}`,
          summary: `Investigation attempt #${inv.attempt} finished with state ${inv.state}`,
          metadata: { investigation_id: inv.id, model_id: inv.model_id },
        });
      }
    }

    for (const rev of reviewsRes.rows) {
      timeline.push({
        timestamp: new Date(rev.created_at).toISOString(),
        event_type: 'incident.reviewed',
        summary: `Review submitted (${rev.decision}): ${rev.reason}`,
        metadata: { review_id: rev.id, decision: rev.decision },
      });
    }

    for (const audit of auditRes.rows) {
      if (audit.action === 'incident.state_changed') {
        const meta = audit.metadata ?? {};
        timeline.push({
          timestamp: new Date(audit.created_at).toISOString(),
          event_type: audit.action,
          summary: `State changed from ${String(meta['from_state'] ?? '?')} to ${String(meta['to_state'] ?? '?')}`,
          metadata: meta,
        });
      } else if (audit.action === 'incident.recovery_observed') {
        timeline.push({
          timestamp: new Date(audit.created_at).toISOString(),
          event_type: audit.action,
          summary: recoverySummary(audit.metadata),
          metadata: audit.metadata ?? {},
        });
      }
    }

    if (inc.resolved_at) {
      timeline.push({
        timestamp: new Date(inc.resolved_at).toISOString(),
        event_type: 'incident.resolved',
        summary: `Incident reached ${inc.state}`,
      });
    }

    timeline.sort((a, b) => a.timestamp.localeCompare(b.timestamp));

    const recentEvents = telemetryRes.rows;
    const errorCount = recentEvents.filter(
      (e) => e.severity === 'ERROR' || e.severity === 'FATAL',
    ).length;
    const latestEventAt = recentEvents[0]
      ? new Date(recentEvents[0].event_time).toISOString()
      : null;

    const recoveryNotes: string[] = [];
    if (inc.state === 'RESOLVED') {
      recoveryNotes.push('Incident is marked RESOLVED.');
    } else if (inc.state === 'MITIGATING') {
      recoveryNotes.push('Incident is currently in MITIGATING state.');
    } else {
      recoveryNotes.push(`Incident is currently in ${inc.state} state.`);
    }
    const recovery = auditRes.rows.filter((a) => a.action === 'incident.recovery_observed').pop();
    recoveryNotes.push(recovery ? `${recoverySummary(recovery.metadata)}.` : 'The detector has not observed a recovery.');
    if (recentEvents.length > 0) {
      recoveryNotes.push(
        `Observed ${recentEvents.length} telemetry events since incident opened (${errorCount} ERROR/FATAL).`,
      );
    } else {
      recoveryNotes.push('No telemetry events observed since incident opened.');
    }

    const report: IncidentReport = {
      generated_at: new Date().toISOString(),
      incident: {
        id: inc.id,
        project_id: inc.project_id,
        fingerprint: inc.fingerprint,
        title: inc.title,
        state: inc.state,
        severity: inc.severity,
        origin: inc.origin,
        affected_services: Array.isArray(inc.affected_services)
          ? inc.affected_services
          : [],
        occurrence_count: Number(inc.occurrence_count),
        version: Number(inc.version),
        opened_at: new Date(inc.opened_at).toISOString(),
        last_seen_at: new Date(inc.last_seen_at).toISOString(),
        resolved_at: inc.resolved_at
          ? new Date(inc.resolved_at).toISOString()
          : null,
      },
      timeline,
      investigation: latestInv
        ? {
            id: latestInv.id,
            attempt: Number(latestInv.attempt),
            state: latestInv.state,
            model_id: latestInv.model_id ?? null,
            prompt_version: latestInv.prompt_version ?? null,
            provider_mode: latestInv.provider_mode,
            langfuse_trace_id: latestInv.langfuse_trace_id ?? null,
            token_usage: latestInv.token_usage ?? null,
            latency_ms:
              latestInv.latency_ms !== null && latestInv.latency_ms !== undefined
                ? Number(latestInv.latency_ms)
                : null,
            started_at: latestInv.started_at
              ? new Date(latestInv.started_at).toISOString()
              : null,
            finished_at: latestInv.finished_at
              ? new Date(latestInv.finished_at).toISOString()
              : null,
          }
        : null,
      observations: Array.isArray(structuredOutput['observations'])
        ? (structuredOutput['observations'] as IncidentReport['observations'])
        : [],
      hypotheses: Array.isArray(structuredOutput['hypotheses'])
        ? (structuredOutput['hypotheses'] as IncidentReport['hypotheses'])
        : [],
      recommended_actions: Array.isArray(structuredOutput['recommended_actions'])
        ? (structuredOutput['recommended_actions'] as IncidentReport['recommended_actions'])
        : [],
      limitations: Array.isArray(structuredOutput['limitations'])
        ? (structuredOutput['limitations'] as string[])
        : [],
      citations,
      reviews: reviewsRes.rows.map((r) => ({
        id: r.id,
        investigation_id: r.investigation_id ?? null,
        actor_id: r.actor_id,
        decision: r.decision,
        revised_summary: r.revised_summary ?? null,
        reason: r.reason,
        incident_version: Number(r.incident_version),
        created_at: new Date(r.created_at).toISOString(),
      })),
      recovery_observations: {
        incident_state: inc.state,
        resolved_at: inc.resolved_at
          ? new Date(inc.resolved_at).toISOString()
          : null,
        total_recent_events: recentEvents.length,
        recent_error_events: errorCount,
        latest_event_at: latestEventAt,
        notes: recoveryNotes,
      },
    };

    if (format === 'markdown') {
      return { format: 'markdown', data: renderMarkdownReport(report) };
    }
    return { format: 'json', data: report };
  }
}

function renderMarkdownReport(report: IncidentReport): string {
  const lines: string[] = [];
  const { incident } = report;

  lines.push(`# Incident Report: ${incident.title}`);
  lines.push('');
  lines.push(`- **Incident ID:** ${incident.id}`);
  lines.push(`- **State:** ${incident.state}`);
  lines.push(`- **Severity:** ${incident.severity}`);
  lines.push(`- **Origin:** ${incident.origin}`);
  lines.push(
    `- **Affected Services:** ${incident.affected_services.length > 0 ? incident.affected_services.join(', ') : 'none'}`,
  );
  lines.push(`- **Opened At:** ${incident.opened_at}`);
  lines.push(`- **Last Seen At:** ${incident.last_seen_at}`);
  lines.push(`- **Resolved At:** ${incident.resolved_at ?? 'N/A'}`);
  lines.push(`- **Generated At:** ${report.generated_at}`);
  lines.push('');

  lines.push('## Timeline');
  for (const entry of report.timeline) {
    lines.push(`- \`${entry.timestamp}\` **${entry.event_type}** — ${entry.summary}`);
  }
  lines.push('');

  lines.push('## Hypotheses');
  if (report.hypotheses.length === 0) {
    lines.push('No hypotheses recorded.');
  } else {
    for (const hyp of report.hypotheses) {
      lines.push(
        `### #${hyp.rank}: ${hyp.cause_category} (${hyp.affected_service}, confidence: ${hyp.confidence})`,
      );
      lines.push(hyp.summary);
      if (hyp.supporting_evidence.length > 0) {
        lines.push(`- Supporting evidence: ${hyp.supporting_evidence.join(', ')}`);
      }
      if (hyp.contradicting_evidence.length > 0) {
        lines.push(`- Contradicting evidence: ${hyp.contradicting_evidence.join(', ')}`);
      }
      if (hyp.limitations) {
        lines.push(`- Limitations: ${hyp.limitations}`);
      }
    }
  }
  lines.push('');

  lines.push('## Citations');
  if (report.citations.length === 0) {
    lines.push('No evidence citations recorded.');
  } else {
    for (const cite of report.citations) {
      lines.push(
        `- **${cite.local_id}** (\`${cite.kind}\`, \`${cite.source_ref}\`): ${cite.excerpt}`,
      );
    }
  }
  lines.push('');

  lines.push('## Review Decisions');
  if (report.reviews.length === 0) {
    lines.push('No human reviews recorded.');
  } else {
    for (const rev of report.reviews) {
      lines.push(
        `- \`${rev.created_at}\` **${rev.decision}** by \`${rev.actor_id}\` (v${rev.incident_version}): ${rev.reason}`,
      );
      if (rev.revised_summary) {
        lines.push(`  - Revised summary: ${rev.revised_summary}`);
      }
    }
  }
  lines.push('');

  lines.push('## Recovery Observations');
  for (const note of report.recovery_observations.notes) {
    lines.push(`- ${note}`);
  }
  lines.push('');

  return lines.join('\n');
}
