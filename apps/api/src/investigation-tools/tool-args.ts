import { HttpStatus } from '@nestjs/common';
import { ApiException } from '../common/api-exception';

export type ArgSpec =
  | { type: 'text'; max: number; required?: boolean }
  | { type: 'slug'; required?: boolean }
  | { type: 'hex32'; required?: boolean }
  | { type: 'enum'; values: readonly string[]; required?: boolean }
  | { type: 'int'; min: number; max: number; default: number }
  | { type: 'time' };

export type ArgSpecs = Record<string, ArgSpec>;
export type Args = Record<string, string | number | undefined>;

const invalid = (message: string) => new ApiException(HttpStatus.BAD_REQUEST, 'INVALID_TOOL_ARGUMENTS', message);

/** Unknown arguments are refused, so a caller cannot smuggle an option that a tool silently ignores. */
export function parseArgs(specs: ArgSpecs, raw: unknown): Args {
  if (raw !== undefined && (typeof raw !== 'object' || raw === null || Array.isArray(raw))) {
    throw invalid('args must be an object');
  }
  const input = (raw ?? {}) as Record<string, unknown>;
  const unknown = Object.keys(input).find((key) => !Object.prototype.hasOwnProperty.call(specs, key));
  if (unknown) throw invalid(`Unknown argument ${unknown.slice(0, 40)}. Allowed: ${Object.keys(specs).join(', ') || 'none'}`);

  const out: Args = {};
  for (const [key, spec] of Object.entries(specs)) {
    const value = input[key];
    if (value === undefined || value === null || value === '') {
      if ('required' in spec && spec.required) throw invalid(`${key} is required`);
      out[key] = spec.type === 'int' ? spec.default : undefined;
      continue;
    }
    if (spec.type === 'int') {
      const n = Number(value);
      if (!Number.isFinite(n)) throw invalid(`${key} must be a number`);
      out[key] = Math.min(Math.max(Math.trunc(n), spec.min), spec.max);
      continue;
    }
    if (typeof value !== 'string') throw invalid(`${key} must be text`);
    const text = value.trim();
    if (spec.type === 'text' && text.length > spec.max) throw invalid(`${key} is longer than ${spec.max} characters`);
    if (spec.type === 'slug' && !/^[a-z0-9-]{1,64}$/.test(text)) throw invalid(`${key} must be a service name`);
    if (spec.type === 'hex32' && !/^[a-f0-9]{32}$/.test(text)) throw invalid(`${key} must be a trace id`);
    if (spec.type === 'enum' && !spec.values.includes(text)) throw invalid(`${key} must be one of ${spec.values.join(', ')}`);
    if (spec.type === 'time' && !Number.isFinite(Date.parse(text))) throw invalid(`${key} must be an ISO date`);
    out[key] = spec.type === 'time' ? new Date(text).toISOString() : text;
  }
  return out;
}

/** Keeps a requested range inside the bounds a session may read. */
export function clampRange(args: Args, bounds: { from: string; to: string }): { from: string; to: string } {
  const lo = Date.parse(bounds.from);
  const hi = Date.parse(bounds.to);
  const from = Math.min(Math.max(args.from ? Date.parse(String(args.from)) : lo, lo), hi);
  const to = Math.min(Math.max(args.to ? Date.parse(String(args.to)) : hi, from), hi);
  return { from: new Date(from).toISOString(), to: new Date(to).toISOString() };
}
