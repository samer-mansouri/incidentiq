import { createHash } from 'node:crypto';
import type {
  AdapterContext,
  DeploymentRecord,
  InfraCategory,
  InfraEnvironment,
  InfraEvent,
  PrimitiveAttribute,
  Severity,
  SourceType,
} from './types.js';

export const REDACTED = '[REDACTED]';
export const CHANGED_MASK = '(changed)';

const SECRET_KEY_PATTERN =
  /(^|[._-])(password|passwd|pwd|secret|token|access_token|refresh_token|id_token|session_token|api_key|apikey|authorization|auth|cookie|set_cookie|set-cookie|private_key|client_secret|signing_key|encryption_key|master_key|credentials?|aws_secret_access_key|aws_access_key_id|ssn|credit_card|card_number|cvv|email|phone|mobile|dsn|connection_string|database_url|redis_url|cert|pem)($|[._-])/i;

const PRIVATE_KEY_BLOCK_PATTERN =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi;

const URL_CREDENTIALS_PATTERN =
  /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi;

const INLINE_PATTERNS: Array<[RegExp, string]> = [
  [PRIVATE_KEY_BLOCK_PATTERN, REDACTED],
  [URL_CREDENTIALS_PATTERN, `$1${REDACTED}@`],
  [/\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi, `Bearer ${REDACTED}`],
  [/\bBasic\s+[A-Za-z0-9+/=]{8,}/gi, `Basic ${REDACTED}`],
  [/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g, REDACTED],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, REDACTED],
  [/\biqk_[A-Za-z0-9_-]{8,}\b/g, REDACTED],
  [/\bsk-[A-Za-z0-9_-]{12,}\b/g, REDACTED],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, REDACTED],
  [/\bglpat-[A-Za-z0-9_-]{16,}\b/g, REDACTED],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, REDACTED],
  [
    /((?:password|passwd|pwd|secret|token|access_token|refresh_token|id_token|api[_-]?key|client[_-]?secret|authorization|aws_secret_access_key|aws_session_token|aws_access_key_id|db_pass(?:word)?|private_key)\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s,;'"&}]+)/gi,
    `$1${REDACTED}`,
  ],
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, REDACTED],
];

export function isSecretLikeKey(key: string): boolean {
  return SECRET_KEY_PATTERN.test(key);
}

export function redactText(input: string): string {
  let out = input;
  for (const [pattern, replacement] of INLINE_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

export function truncate(input: string, maxLength: number): string {
  if (input.length <= maxLength) {
    return input;
  }
  if (maxLength <= 3) {
    return input.slice(0, maxLength);
  }
  return `${input.slice(0, maxLength - 3)}...`;
}

export function sanitizeAttributes(
  input: Record<string, unknown>,
  maxProps = 32,
): Record<string, PrimitiveAttribute> {
  const result: Record<string, PrimitiveAttribute> = {};
  let count = 0;
  for (const [rawKey, value] of Object.entries(input)) {
    if (count >= maxProps) {
      break;
    }
    const key = rawKey.trim();
    if (!key) {
      continue;
    }
    if (value === undefined) {
      continue;
    }
    if (isSecretLikeKey(key)) {
      result[key] = REDACTED;
      count += 1;
      continue;
    }
    if (value === null || typeof value === 'boolean') {
      result[key] = value;
      count += 1;
    } else if (typeof value === 'number') {
      if (Number.isFinite(value)) {
        result[key] = value;
        count += 1;
      }
    } else if (typeof value === 'string') {
      result[key] = truncate(redactText(value), 1024);
      count += 1;
    }
  }
  return result;
}

export function sanitizeServiceSlug(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') {
    return null;
  }
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/g, '');
  return slug && /^[a-z0-9-]+$/.test(slug) ? slug : null;
}

export function stripReplicaSuffix(name: string): string {
  return name.trim().replace(/[-_]\d+$/, '');
}

export function resolveService(
  ctx: AdapterContext,
  ...candidates: Array<string | null | undefined>
): string | null {
  for (const candidate of candidates) {
    if (!candidate) {
      continue;
    }
    const mapped = ctx.serviceMap[candidate] ?? ctx.serviceMap[candidate.toLowerCase()];
    if (mapped) {
      const slug = sanitizeServiceSlug(mapped);
      if (slug) {
        return slug;
      }
    }
  }
  for (const candidate of candidates) {
    const slug = sanitizeServiceSlug(candidate);
    if (slug) {
      return slug;
    }
  }
  return null;
}

export function stableEventKey(parts: Array<string | number | null | undefined>): string {
  const joined = parts
    .map((p) => (p === null || p === undefined ? '' : String(p).trim()))
    .filter((p) => p.length > 0)
    .join(':')
    .replace(/[\r\n\t]+/g, ' ');
  const key = joined || `event:${createHash('sha256').update('empty').digest('hex').slice(0, 16)}`;
  if (key.length <= 200) {
    return key;
  }
  const hash = createHash('sha256').update(key).digest('hex').slice(0, 16);
  return `${key.slice(0, 183)}:${hash}`;
}

export function hashShort(input: string): string {
  return createHash('sha256').update(input).digest('hex').slice(0, 12);
}

export function nowIso(ctx: AdapterContext): string {
  return ctx.now ? ctx.now() : new Date().toISOString();
}

export function toIso(value: unknown, fallback: string): string {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value > 1e15 ? Math.floor(value / 1e6) : value > 1e12 ? value : value * 1000;
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) {
      return d.toISOString();
    }
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num)) {
        return toIso(num, fallback);
      }
    }
    const parsed = Date.parse(trimmed);
    if (!Number.isNaN(parsed)) {
      return new Date(parsed).toISOString();
    }
  }
  return fallback;
}

export function stripSqlLiterals(sql: string): string {
  let out = sql;
  // Dollar-quoted strings: $$...$$ or $tag$...$tag$
  out = out.replace(/\$([A-Za-z0-9_]*)\$[\s\S]*?\$\1\$/g, '?');
  // Escaped or standard single-quoted strings
  out = out.replace(/E?'(?:''|\\'|[^'])*'/gi, '?');
  // Hex bytea literals
  out = out.replace(/\b0x[0-9a-f]+\b/gi, '?');
  // Standalone numeric literals (not part of identifiers)
  out = out.replace(/(?<![A-Za-z0-9_$])-?\d+(?:\.\d+)?(?![A-Za-z0-9_$])/g, '?');
  return out;
}

export function stripUrlQuery(pathOrUrl: string): string {
  const qIndex = pathOrUrl.indexOf('?');
  const cleaned = qIndex >= 0 ? pathOrUrl.slice(0, qIndex) : pathOrUrl;
  const hIndex = cleaned.indexOf('#');
  return hIndex >= 0 ? cleaned.slice(0, hIndex) : cleaned;
}

export function parseEnvironment(raw: string | undefined): InfraEnvironment {
  const normalized = (raw ?? 'simulation').trim().toLowerCase();
  if (normalized === 'staging' || normalized === 'development' || normalized === 'test') {
    return normalized;
  }
  return 'simulation';
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function asString(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
}

export function asNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function sanitizeTraceId(raw: unknown): string | null {
  const str = asString(raw)?.toLowerCase();
  return str && /^[a-f0-9]{32}$/.test(str) ? str : null;
}

export function sanitizeSpanId(raw: unknown): string | null {
  const str = asString(raw)?.toLowerCase();
  return str && /^[a-f0-9]{16}$/.test(str) ? str : null;
}

export function sanitizeCommitSha(raw: unknown): string | null {
  const str = asString(raw)?.toLowerCase();
  return str && /^[a-f0-9]{7,64}$/.test(str) ? str : null;
}

export interface EventDraft {
  event_key: string;
  source_type: SourceType;
  cluster?: string | null;
  namespace?: string | null;
  service?: string | null;
  resource_kind?: string | null;
  resource_name?: string | null;
  workload?: string | null;
  container?: string | null;
  host?: string | null;
  event_time?: string;
  observed_time?: string;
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
  attributes?: Record<string, unknown>;
}

function setOptionalString(
  target: Record<string, unknown>,
  key: string,
  value: string | null | undefined,
  maxLength: number,
): void {
  if (value === undefined) {
    return;
  }
  if (value === null) {
    return;
  }
  const trimmed = value.trim();
  if (trimmed.length > 0) {
    target[key] = truncate(redactText(trimmed), maxLength);
  }
}

export function buildEvent(draft: EventDraft, ctx: AdapterContext): InfraEvent {
  const observed = draft.observed_time ?? nowIso(ctx);
  const eventTime = draft.event_time ?? observed;
  const operation = truncate(redactText(draft.operation.trim() || 'event'), 128);
  const message = truncate(redactText(draft.message.trim() || operation), 2048);
  const event: InfraEvent = {
    schema_version: 1,
    event_key: stableEventKey([draft.event_key]),
    source_type: draft.source_type,
    environment: ctx.environment,
    event_time: toIso(eventTime, observed),
    observed_time: toIso(observed, observed),
    severity: draft.severity,
    category: draft.category,
    operation,
    message,
  };

  const writable = event as unknown as Record<string, unknown>;
  setOptionalString(writable, 'cluster', draft.cluster ?? ctx.cluster, 128);
  setOptionalString(writable, 'namespace', draft.namespace ?? ctx.namespace, 128);
  const serviceSlug = sanitizeServiceSlug(draft.service);
  if (serviceSlug) {
    event.service = serviceSlug;
  }
  setOptionalString(writable, 'resource_kind', draft.resource_kind, 64);
  setOptionalString(writable, 'resource_name', draft.resource_name, 256);
  setOptionalString(writable, 'workload', draft.workload, 128);
  setOptionalString(writable, 'container', draft.container, 128);
  setOptionalString(writable, 'host', draft.host ?? ctx.host, 128);
  setOptionalString(writable, 'execution_id', draft.execution_id, 128);
  setOptionalString(writable, 'correlation_id', draft.correlation_id, 128);
  const traceId = sanitizeTraceId(draft.trace_id);
  if (traceId) {
    event.trace_id = traceId;
  }
  const spanId = sanitizeSpanId(draft.span_id);
  if (spanId) {
    event.span_id = spanId;
  }
  setOptionalString(writable, 'revision', draft.revision, 128);
  setOptionalString(writable, 'previous_revision', draft.previous_revision, 128);

  if (draft.attributes) {
    const cleaned = sanitizeAttributes(draft.attributes);
    if (Object.keys(cleaned).length > 0) {
      event.attributes = cleaned;
    }
  }

  return event;
}

export function buildDeploymentRecord(
  draft: Omit<DeploymentRecord, 'schema_version' | 'environment'> & {
    environment?: InfraEnvironment;
  },
  ctx: AdapterContext,
): DeploymentRecord | null {
  const service = sanitizeServiceSlug(draft.service);
  if (!service) {
    return null;
  }
  const revision = truncate(redactText(draft.revision.trim()), 128);
  if (!revision) {
    return null;
  }
  const externalKey = stableEventKey([draft.external_key]);
  const fallbackTime = nowIso(ctx);
  const record: DeploymentRecord = {
    schema_version: 1,
    external_key: externalKey,
    service,
    environment: draft.environment ?? ctx.environment,
    kind: draft.kind,
    revision,
    status: draft.status,
    started_at: toIso(draft.started_at, fallbackTime),
  };

  if (draft.previous_revision) {
    record.previous_revision = truncate(redactText(draft.previous_revision.trim()), 128);
  }
  const sha = sanitizeCommitSha(draft.commit_sha);
  if (sha) {
    record.commit_sha = sha;
  }
  if (draft.image_digest) {
    record.image_digest = truncate(redactText(draft.image_digest.trim()), 200);
  }
  if (draft.change_summary) {
    record.change_summary = truncate(redactText(draft.change_summary.trim()), 2000);
  }
  if (draft.config_changes && draft.config_changes.length > 0) {
    record.config_changes = draft.config_changes.slice(0, 50).map((c) => ({
      key: truncate(c.key.trim(), 128),
      before: c.before === null ? null : truncate(redactText(c.before), 256),
      after: c.after === null ? null : truncate(redactText(c.after), 256),
    }));
  }
  if (draft.finished_at) {
    record.finished_at = toIso(draft.finished_at, fallbackTime);
  }

  return record;
}

export function parseJsonLines(raw: unknown): Record<string, unknown>[] {
  if (Array.isArray(raw)) {
    return raw.filter(isRecord);
  }
  if (isRecord(raw)) {
    return [raw];
  }
  if (typeof raw !== 'string') {
    return [];
  }
  const results: Record<string, unknown>[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRecord(parsed)) {
        results.push(parsed);
      }
    } catch {
      // Non-JSON lines are skipped by JSON-line parsers
    }
  }
  return results;
}
