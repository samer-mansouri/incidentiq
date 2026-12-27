import { HttpStatus, Injectable } from '@nestjs/common';
import { ApiException } from '../common/api-exception';
import { DatabaseService } from '../database/database.service';
import { EVENT_COLUMNS } from './infrastructure.service';

/** How an investigation used an event. "collected" means it was read, not that it explains anything. */
type Use = 'supports' | 'contradicts' | 'collected';

interface AlertLink {
  type: 'alert';
  alert_id: string;
  summary: string;
  created_at: Date;
}

interface InvestigationLink {
  type: 'investigation';
  investigation_id: string;
  attempt: number;
  created_at: Date;
  evidence_id: string;
  use: Use;
  hypothesis: { rank: number; state: string | null; cause_category: string; affected_service: string | null } | null;
}

type Link = AlertLink | InvestigationLink;

interface LinkRow {
  incident_id: string;
  event_id: string;
  alert_id: string | null;
  summary: string | null;
  created_at: Date;
  investigation_id: string | null;
  attempt: number | null;
  evidence_id: string | null;
  hypotheses: Array<Record<string, unknown>> | null;
}

/**
 * Relations that were stored when they arose: the events that made an alert fire, and the events in the evidence of
 * an investigation. An event is never related to an incident only because time and service happen to match.
 */
const LINKS = `
  SELECT ia.incident_id, ids.event_id, a.id AS alert_id, a.summary, a.created_at,
         NULL::uuid AS investigation_id, NULL::int AS attempt, NULL::text AS evidence_id, NULL::jsonb AS hypotheses
  FROM platform.alerts a
  JOIN platform.incident_alerts ia ON ia.project_id = a.project_id AND ia.alert_id = a.id
  CROSS JOIN LATERAL jsonb_array_elements_text(
    CASE WHEN jsonb_typeof(a.evidence->'infra_event_ids') = 'array' THEN a.evidence->'infra_event_ids' ELSE '[]'::jsonb END) AS ids(event_id)
  WHERE a.project_id = $1
  UNION ALL
  SELECT i.incident_id, substr(e.entry->>'source_ref', 7), NULL, NULL, i.created_at, i.id, i.attempt, e.entry->>'local_id', f.structured_output->'hypotheses'
  FROM platform.findings f
  JOIN platform.investigations i ON i.project_id = f.project_id AND i.id = f.investigation_id
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(f.structured_output->'evidence_registry') = 'array' THEN f.structured_output->'evidence_registry' ELSE '[]'::jsonb END) AS e(entry)
  WHERE f.project_id = $1 AND e.entry->>'source_ref' LIKE 'infra:%'`;

const cites = (h: Record<string, unknown>, key: string, id: string) => Array.isArray(h[key]) && (h[key] as unknown[]).includes(id);

function toLink(row: LinkRow): Link {
  if (row.alert_id) return { type: 'alert', alert_id: row.alert_id, summary: row.summary ?? '', created_at: row.created_at };
  const id = row.evidence_id ?? '';
  const ranked = [...(Array.isArray(row.hypotheses) ? row.hypotheses : [])].sort((x, y) => Number(x.rank ?? 99) - Number(y.rank ?? 99));
  const supported = ranked.find((h) => cites(h, 'supporting_evidence', id));
  const hypothesis = supported ?? ranked.find((h) => cites(h, 'contradicting_evidence', id));
  return {
    type: 'investigation',
    investigation_id: row.investigation_id!,
    attempt: row.attempt ?? 1,
    created_at: row.created_at,
    evidence_id: id,
    use: supported ? 'supports' : hypothesis ? 'contradicts' : 'collected',
    hypothesis: hypothesis
      ? {
          rank: Number(hypothesis.rank ?? 0),
          state: typeof hypothesis.state === 'string' ? hypothesis.state : null,
          cause_category: String(hypothesis.cause_category ?? ''),
          affected_service: typeof hypothesis.affected_service === 'string' ? hypothesis.affected_service : null,
        }
      : null,
  };
}

@Injectable()
export class EventLinksService {
  constructor(private readonly db: DatabaseService) {}

  async eventWithIncidents(projectId: string, eventId: string) {
    const event = await this.db.query(`SELECT ${EVENT_COLUMNS} FROM platform.infra_events WHERE project_id = $1 AND id = $2`, [projectId, eventId]);
    if (!event.rows[0]) throw new ApiException(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'Event not found');
    const res = await this.db.query<LinkRow & { title: string; state: string; severity: string; opened_at: Date }>(
      `SELECT l.*, n.title, n.state, n.severity, n.opened_at
       FROM (${LINKS}) AS l JOIN platform.incidents n ON n.project_id = $1 AND n.id = l.incident_id
       WHERE l.event_id = $2 ORDER BY n.opened_at DESC, l.created_at LIMIT 200`,
      [projectId, eventId],
    );
    const incidents = new Map<string, { id: string; title: string; state: string; severity: string; opened_at: Date; links: Link[] }>();
    for (const row of res.rows) {
      const found = incidents.get(row.incident_id) ?? { id: row.incident_id, title: row.title, state: row.state, severity: row.severity, opened_at: row.opened_at, links: [] };
      found.links.push(toLink(row));
      incidents.set(row.incident_id, found);
    }
    return { event: event.rows[0], incidents: [...incidents.values()] };
  }

  async eventsOfIncident(projectId: string, incidentId: string) {
    const [links, older] = await Promise.all([
      this.db.query<LinkRow>(`SELECT l.* FROM (${LINKS}) AS l WHERE l.incident_id = $2 ORDER BY l.created_at LIMIT 1000`, [projectId, incidentId]),
      this.db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM platform.alerts a JOIN platform.incident_alerts ia ON ia.project_id = a.project_id AND ia.alert_id = a.id
         WHERE a.project_id = $1 AND ia.incident_id = $2 AND a.evidence->>'rule_id' = 'infrastructure_failure' AND NOT a.evidence ? 'infra_event_ids'`,
        [projectId, incidentId],
      ),
    ]);
    const byEvent = new Map<string, Link[]>();
    for (const row of links.rows) byEvent.set(row.event_id, [...(byEvent.get(row.event_id) ?? []), toLink(row)]);
    const events = await this.db.query<{ id: string }>(
      `SELECT ${EVENT_COLUMNS} FROM platform.infra_events WHERE project_id = $1 AND id::text = ANY($2::text[]) ORDER BY event_time`,
      [projectId, [...byEvent.keys()]],
    );
    return {
      items: events.rows.map((event) => ({ event, links: byEvent.get(event.id)! })),
      // Alerts from before the events were stored with them. Their events are unknown and are not guessed.
      alerts_without_events: older.rows[0]?.n ?? 0,
    };
  }
}
