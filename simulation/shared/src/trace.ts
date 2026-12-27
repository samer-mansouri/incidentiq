import { randomBytes, randomUUID } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';

export interface ParsedTraceparent {
  traceId: string;
  parentSpanId: string;
  traceFlags: string;
}

export interface TraceContext {
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  traceFlags: string;
  requestId: string;
  traceparent: string;
  /** Control requests are printed locally and never exported: they would name the injected fault. */
  local?: boolean;
}

const TRACEPARENT_RE = /^00-([a-f0-9]{32})-([a-f0-9]{16})-([a-f0-9]{2})$/;
const ZERO_TRACE_ID = '00000000000000000000000000000000';
const ZERO_SPAN_ID = '0000000000000000';

export function generateTraceId(): string {
  return randomBytes(16).toString('hex');
}

export function generateSpanId(): string {
  return randomBytes(8).toString('hex');
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

export function parseTraceparent(header: string | string[] | undefined): ParsedTraceparent | null {
  const raw = firstHeader(header)?.trim().toLowerCase();
  if (!raw) return null;
  const match = TRACEPARENT_RE.exec(raw);
  if (!match) return null;
  const [, traceId, parentSpanId, traceFlags] = match;
  if (!traceId || !parentSpanId || !traceFlags) return null;
  if (traceId === ZERO_TRACE_ID || parentSpanId === ZERO_SPAN_ID) return null;
  return { traceId, parentSpanId, traceFlags };
}

export function formatTraceparent(traceId: string, spanId: string, traceFlags = '01'): string {
  return `00-${traceId}-${spanId}-${traceFlags}`;
}

export function extractOrCreateTraceContext(
  headers: IncomingHttpHeaders | Record<string, string | string[] | undefined>
): TraceContext {
  const parsed = parseTraceparent(headers['traceparent']);
  const traceId = parsed?.traceId ?? generateTraceId();
  const traceFlags = parsed?.traceFlags ?? '01';
  const spanId = generateSpanId();

  const rawRequestId = firstHeader(headers['x-request-id'])?.trim();
  const requestId = rawRequestId && rawRequestId.length <= 128 ? rawRequestId : randomUUID();

  return {
    traceId,
    spanId,
    parentSpanId: parsed?.parentSpanId ?? null,
    traceFlags,
    requestId,
    traceparent: formatTraceparent(traceId, spanId, traceFlags)
  };
}

export function buildPropagationHeaders(ctx: TraceContext): Record<string, string> {
  return {
    traceparent: ctx.traceparent,
    'x-request-id': ctx.requestId
  };
}
