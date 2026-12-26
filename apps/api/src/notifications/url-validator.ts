export const DEFAULT_NOTIFICATION_ALLOWED_HOSTS = 'localhost,127.0.0.1';

export type NotificationSeverity = 'low' | 'medium' | 'high' | 'critical';

export function parseAllowedHosts(
  rawEnv = process.env.NOTIFICATION_ALLOWED_HOSTS,
): string[] {
  const source =
    rawEnv === undefined || rawEnv.trim() === ''
      ? DEFAULT_NOTIFICATION_ALLOWED_HOSTS
      : rawEnv;
  return source
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0);
}

function normalizeHostForCompare(host: string): string {
  const lower = host.toLowerCase();
  if (lower.startsWith('[') && lower.endsWith(']')) {
    return lower.slice(1, -1);
  }
  return lower;
}

function extractRawAuthorityHost(rawUrl: string): string | null {
  const match = rawUrl.match(/^https?:\/\/([^/?#]+)/i);
  if (!match) {
    return null;
  }
  const authority = match[1]!;
  if (authority.includes('@')) {
    return null;
  }
  if (authority.startsWith('[')) {
    const closeIdx = authority.indexOf(']');
    if (closeIdx === -1) return null;
    const afterBracket = authority.slice(closeIdx + 1);
    if (afterBracket !== '' && !/^:[0-9]+$/.test(afterBracket)) {
      return null;
    }
    return authority.slice(0, closeIdx + 1).toLowerCase();
  }
  const colonIdx = authority.indexOf(':');
  if (colonIdx === -1) {
    return authority.toLowerCase();
  }
  const port = authority.slice(colonIdx + 1);
  if (!/^[0-9]+$/.test(port)) {
    return null;
  }
  return authority.slice(0, colonIdx).toLowerCase();
}

export interface UrlValidationResult {
  valid: boolean;
  reason?: string;
  url?: URL;
}

function hasDisallowedUrlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f || code === 0x5c) {
      return true;
    }
  }
  return false;
}

export function validateNotificationUrl(
  rawUrl: unknown,
  allowedHosts: string[] = parseAllowedHosts(),
): UrlValidationResult {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > 2048) {
    return { valid: false, reason: 'URL must be a non-empty string' };
  }
  if (rawUrl !== rawUrl.trim() || /\s/.test(rawUrl) || hasDisallowedUrlChar(rawUrl)) {
    return { valid: false, reason: 'URL contains disallowed characters' };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { valid: false, reason: 'URL is malformed' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { valid: false, reason: 'URL scheme must be http or https' };
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return { valid: false, reason: 'URL must not contain credentials' };
  }

  const rawHost = extractRawAuthorityHost(rawUrl);
  if (!rawHost) {
    return { valid: false, reason: 'URL authority is invalid' };
  }

  const parsedHost = parsed.hostname.toLowerCase();
  if (!parsedHost) {
    return { valid: false, reason: 'URL hostname is empty' };
  }

  // Reject non-canonical IP representations (decimal, hex, octal, short IPv4)
  // and any discrepancy between the raw host and the normalized URL hostname.
  if (rawHost !== parsedHost) {
    return {
      valid: false,
      reason: 'URL host must be in canonical form matching the allowlist',
    };
  }

  const normalizedCandidate = normalizeHostForCompare(parsedHost);
  const allowedSet = new Set(allowedHosts.map(normalizeHostForCompare));
  if (!allowedSet.has(normalizedCandidate)) {
    return {
      valid: false,
      reason: 'URL host is not in NOTIFICATION_ALLOWED_HOSTS',
    };
  }

  return { valid: true, url: parsed };
}

export function maskWebhookUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '***';
    }
    return `${parsed.protocol}//${parsed.host}/***`;
  } catch {
    return '***';
  }
}
