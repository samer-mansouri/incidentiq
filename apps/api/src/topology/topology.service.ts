import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../database/database.service';

export type NodeKind = 'service' | 'database' | 'cache' | 'queue' | 'external';

export interface TopologyEdge {
  from: string;
  to: string;
  to_kind: NodeKind;
  basis: 'trace' | 'declared';
  calls: number;
  errors: number;
  p95_ms: number | null;
}

export interface TopologyNode {
  id: string;
  kind: NodeKind;
  requests: number;
  errors: number;
  p95_ms: number | null;
}

export interface Topology {
  from: string;
  to: string;
  nodes: TopologyNode[];
  edges: TopologyEdge[];
}

const round = (v: unknown) => (v === null || v === undefined ? null : Math.round(Number(v) * 10) / 10);

/**
 * Dependency graph for a time range. An edge exists only when a span proves the call
 * (a child whose parent belongs to another service, or a client span naming its peer)
 * or when the project declares the dependency; declared-only edges carry zero calls.
 */
@Injectable()
export class TopologyService {
  constructor(private readonly db: DatabaseService) {}

  async build(projectId: string, from: string, to: string): Promise<Topology> {
    const window = [projectId, from, to];
    const [calls, peers, nodes, declared] = await this.db.withTransaction(async (db) => {
      // A new project has no table statistics yet. The planner then expects one row and compares every span with
      // every other one, which takes minutes for a few thousand spans.
      await db.query('SET LOCAL enable_nestloop = off');
      return [
        await db.query(
          `SELECT p.service_slug AS "from", c.service_slug AS "to", count(*)::int AS calls,
                  count(*) FILTER (WHERE c.status = 'error' OR p.status = 'error')::int AS errors,
                  percentile_cont(0.95) WITHIN GROUP (ORDER BY p.duration_ms) AS p95_ms
           FROM platform.trace_spans c
           JOIN platform.trace_spans p
             ON p.project_id = c.project_id AND p.trace_id = c.trace_id AND p.span_id = c.parent_span_id
            AND p.start_time >= $2::timestamptz - interval '10 minutes' AND p.start_time <= $3::timestamptz + interval '1 minute'
           WHERE c.project_id = $1 AND c.start_time >= $2::timestamptz AND c.start_time <= $3::timestamptz
             AND c.service_slug <> p.service_slug
           GROUP BY 1, 2`,
          window,
        ),
        await db.query(
          `SELECT s.service_slug AS "from", s.peer_service AS "to", s.peer_kind AS kind, count(*)::int AS calls,
                  count(*) FILTER (WHERE s.status = 'error')::int AS errors,
                  percentile_cont(0.95) WITHIN GROUP (ORDER BY s.duration_ms) AS p95_ms
           FROM platform.trace_spans s
           WHERE s.project_id = $1 AND s.start_time >= $2::timestamptz AND s.start_time <= $3::timestamptz
             AND s.kind IN ('client', 'producer') AND s.peer_service IS NOT NULL AND s.peer_service <> s.service_slug
             AND NOT EXISTS (
               SELECT 1 FROM platform.trace_spans c
               WHERE c.project_id = s.project_id AND c.trace_id = s.trace_id AND c.parent_span_id = s.span_id
                 AND c.service_slug <> s.service_slug
                 AND c.start_time >= $2::timestamptz - interval '1 minute' AND c.start_time <= $3::timestamptz + interval '10 minutes')
           GROUP BY 1, 2, 3`,
          window,
        ),
        await db.query(
          `SELECT service_slug AS id, count(*)::int AS requests,
                  count(*) FILTER (WHERE status = 'error' OR http_status >= 500)::int AS errors,
                  percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms) AS p95_ms
           FROM platform.trace_spans
           WHERE project_id = $1 AND start_time >= $2::timestamptz AND start_time <= $3::timestamptz
             AND kind IN ('server', 'consumer')
           GROUP BY 1`,
          window,
        ),
        await db.query<{ slug: string; dependencies: string[] }>(
          `SELECT slug, dependencies FROM platform.services WHERE project_id = $1`,
          [projectId],
        ),
      ] as const;
    });

    const edges = new Map<string, TopologyEdge>();
    for (const row of [...calls.rows, ...peers.rows]) {
      const key = `${row.from}>${row.to}`;
      const prev = edges.get(key);
      edges.set(key, {
        from: row.from,
        to: row.to,
        to_kind: (row.kind as NodeKind | undefined) ?? prev?.to_kind ?? 'service',
        basis: 'trace',
        calls: Number(row.calls) + (prev?.calls ?? 0),
        errors: Number(row.errors) + (prev?.errors ?? 0),
        p95_ms: Math.max(round(row.p95_ms) ?? 0, prev?.p95_ms ?? 0),
      });
    }
    for (const svc of declared.rows) {
      for (const dep of svc.dependencies ?? []) {
        const key = `${svc.slug}>${dep}`;
        if (!edges.has(key)) {
          edges.set(key, { from: svc.slug, to: dep, to_kind: 'service', basis: 'declared', calls: 0, errors: 0, p95_ms: null });
        }
      }
    }

    const all = new Map<string, TopologyNode>();
    const touch = (id: string, kind: NodeKind) => {
      const node = all.get(id);
      if (!node) all.set(id, { id, kind, requests: 0, errors: 0, p95_ms: null });
      else if (node.kind === 'service' && kind !== 'service') node.kind = kind;
    };
    for (const svc of declared.rows) touch(svc.slug, 'service');
    for (const edge of edges.values()) {
      touch(edge.from, 'service');
      touch(edge.to, edge.to_kind);
    }
    for (const row of nodes.rows) {
      touch(row.id, 'service');
      Object.assign(all.get(row.id)!, { requests: Number(row.requests), errors: Number(row.errors), p95_ms: round(row.p95_ms) });
    }
    return {
      from,
      to,
      nodes: [...all.values()].sort((a, b) => a.id.localeCompare(b.id)),
      edges: [...edges.values()].sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to)),
    };
  }
}
