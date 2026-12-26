export interface PostmortemTimelineEntry {
  at: string;
  label: string;
  source: string;
}

export interface PostmortemFollowUp {
  action: string;
  owner: string | null;
}

export interface PostmortemEvidenceItem {
  id: string;
  kind: string;
  source_ref: string;
  excerpt: string;
}

export interface PostmortemBody {
  summary: string | null;
  impact: {
    affected_services: string[];
    failed_requests: number | null;
    total_requests: number | null;
    duration_seconds: number | null;
  };
  timeline: PostmortemTimelineEntry[];
  detection: string | null;
  root_cause: {
    text: string | null;
    basis: 'reviewed' | 'unreviewed' | 'undetermined';
    evidence_ids: string[];
  };
  contributing_factors: string[];
  mitigation: string | null;
  recovery: string | null;
  lessons: string[];
  follow_ups: PostmortemFollowUp[];
  evidence: PostmortemEvidenceItem[];
}

const NOT_RECORDED = 'Not recorded';

const ROOT_CAUSE_BASIS = new Set(['reviewed', 'unreviewed', 'undetermined']);

/**
 * Escapes untrusted text for safe inline inclusion in Markdown so it cannot
 * inject headings, links, images, emphasis, code spans, tables, or HTML.
 */
export function escapeMarkdownInline(value: string): string {
  return value
    .replace(/\r\n|\r|\n/g, ' ')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/([\\`*_{}[\]()#+\-!|~])/g, '\\$1');
}

/**
 * Escapes untrusted text for safe paragraph inclusion in Markdown while
 * preserving explicit line breaks safely without allowing block injection.
 */
export function escapeMarkdownBlock(value: string): string {
  return value
    .replace(/\r\n|\r/g, '\n')
    .split('\n')
    .map((line) =>
      line
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/([\\`*_{}[\]()#+\-!|~])/g, '\\$1'),
    )
    .join('\n');
}

function nullableText(value: string | null): string {
  return value === null || value.trim() === ''
    ? NOT_RECORDED
    : escapeMarkdownBlock(value);
}

function nullableNumber(value: number | null, suffix = ''): string {
  return value === null ? NOT_RECORDED : `${value}${suffix}`;
}

export function renderPostmortemMarkdown(
  title: string,
  incidentId: string,
  version: number,
  body: PostmortemBody,
): string {
  const lines: string[] = [];

  lines.push(`# Postmortem: ${escapeMarkdownInline(title)}`);
  lines.push('');
  lines.push(`- **Incident ID:** ${escapeMarkdownInline(incidentId)}`);
  lines.push(`- **Version:** ${version}`);
  lines.push('');

  lines.push('## Summary');
  lines.push(nullableText(body.summary));
  lines.push('');

  lines.push('## Impact');
  lines.push(
    `- **Affected Services:** ${
      body.impact.affected_services.length > 0
        ? body.impact.affected_services.map(escapeMarkdownInline).join(', ')
        : NOT_RECORDED
    }`,
  );
  lines.push(
    `- **Failed Requests:** ${nullableNumber(body.impact.failed_requests)}`,
  );
  lines.push(
    `- **Total Requests:** ${nullableNumber(body.impact.total_requests)}`,
  );
  lines.push(
    `- **Duration:** ${nullableNumber(body.impact.duration_seconds, ' s')}`,
  );
  lines.push('');

  lines.push('## Timeline');
  if (body.timeline.length === 0) {
    lines.push(NOT_RECORDED);
  } else {
    for (const entry of body.timeline) {
      lines.push(
        `- ${escapeMarkdownInline(entry.at)} (${escapeMarkdownInline(entry.source)}): ${escapeMarkdownInline(entry.label)}`,
      );
    }
  }
  lines.push('');

  lines.push('## Detection');
  lines.push(nullableText(body.detection));
  lines.push('');

  lines.push('## Root Cause');
  lines.push(`- **Basis:** ${escapeMarkdownInline(body.root_cause.basis)}`);
  lines.push(
    `- **Evidence IDs:** ${
      body.root_cause.evidence_ids.length > 0
        ? body.root_cause.evidence_ids.map(escapeMarkdownInline).join(', ')
        : NOT_RECORDED
    }`,
  );
  lines.push('');
  lines.push(nullableText(body.root_cause.text));
  lines.push('');

  lines.push('## Contributing Factors');
  if (body.contributing_factors.length === 0) {
    lines.push(NOT_RECORDED);
  } else {
    for (const factor of body.contributing_factors) {
      lines.push(`- ${escapeMarkdownInline(factor)}`);
    }
  }
  lines.push('');

  lines.push('## Mitigation');
  lines.push(nullableText(body.mitigation));
  lines.push('');

  lines.push('## Recovery');
  lines.push(nullableText(body.recovery));
  lines.push('');

  lines.push('## Lessons Learned');
  if (body.lessons.length === 0) {
    lines.push(NOT_RECORDED);
  } else {
    for (const lesson of body.lessons) {
      lines.push(`- ${escapeMarkdownInline(lesson)}`);
    }
  }
  lines.push('');

  lines.push('## Follow-ups');
  if (body.follow_ups.length === 0) {
    lines.push(NOT_RECORDED);
  } else {
    for (const item of body.follow_ups) {
      const owner = item.owner ? escapeMarkdownInline(item.owner) : NOT_RECORDED;
      lines.push(`- ${escapeMarkdownInline(item.action)} (Owner: ${owner})`);
    }
  }
  lines.push('');

  lines.push('## Evidence');
  if (body.evidence.length === 0) {
    lines.push(NOT_RECORDED);
  } else {
    for (const ev of body.evidence) {
      lines.push(
        `- **${escapeMarkdownInline(ev.id)}** (${escapeMarkdownInline(ev.kind)}, ${escapeMarkdownInline(ev.source_ref)}): ${escapeMarkdownInline(ev.excerpt)}`,
      );
    }
  }
  lines.push('');

  return lines.join('\n');
}

function isStringOrNull(v: unknown): v is string | null {
  return v === null || typeof v === 'string';
}

function isFiniteNumberOrNull(v: unknown): v is number | null {
  return v === null || (typeof v === 'number' && Number.isFinite(v) && v >= 0);
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((item) => typeof item === 'string');
}

export function validatePostmortemBody(raw: unknown): raw is PostmortemBody {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;

  if (!isStringOrNull(obj['summary'])) return false;
  if (!isStringOrNull(obj['detection'])) return false;
  if (!isStringOrNull(obj['mitigation'])) return false;
  if (!isStringOrNull(obj['recovery'])) return false;
  if (!isStringArray(obj['contributing_factors'])) return false;
  if (!isStringArray(obj['lessons'])) return false;

  const impact = obj['impact'];
  if (!impact || typeof impact !== 'object' || Array.isArray(impact)) {
    return false;
  }
  const imp = impact as Record<string, unknown>;
  if (!isStringArray(imp['affected_services'])) return false;
  if (!isFiniteNumberOrNull(imp['failed_requests'])) return false;
  if (!isFiniteNumberOrNull(imp['total_requests'])) return false;
  if (!isFiniteNumberOrNull(imp['duration_seconds'])) return false;

  const rc = obj['root_cause'];
  if (!rc || typeof rc !== 'object' || Array.isArray(rc)) return false;
  const rootCause = rc as Record<string, unknown>;
  if (!isStringOrNull(rootCause['text'])) return false;
  if (
    typeof rootCause['basis'] !== 'string' ||
    !ROOT_CAUSE_BASIS.has(rootCause['basis'])
  ) {
    return false;
  }
  if (!isStringArray(rootCause['evidence_ids'])) return false;

  if (!Array.isArray(obj['timeline'])) return false;
  for (const item of obj['timeline']) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    const t = item as Record<string, unknown>;
    if (
      typeof t['at'] !== 'string' ||
      typeof t['label'] !== 'string' ||
      typeof t['source'] !== 'string'
    ) {
      return false;
    }
  }

  if (!Array.isArray(obj['follow_ups'])) return false;
  for (const item of obj['follow_ups']) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    const f = item as Record<string, unknown>;
    if (typeof f['action'] !== 'string' || !isStringOrNull(f['owner'])) {
      return false;
    }
  }

  if (!Array.isArray(obj['evidence'])) return false;
  for (const item of obj['evidence']) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    const e = item as Record<string, unknown>;
    if (
      typeof e['id'] !== 'string' ||
      typeof e['kind'] !== 'string' ||
      typeof e['source_ref'] !== 'string' ||
      typeof e['excerpt'] !== 'string'
    ) {
      return false;
    }
  }

  return true;
}
