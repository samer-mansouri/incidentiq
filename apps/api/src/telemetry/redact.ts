export const REDACTED = '[REDACTED]';

const SENSITIVE_KEY_PATTERN =
  /(^|[._-])(password|passwd|pwd|secret|token|access_token|refresh_token|id_token|api_key|apikey|authorization|auth|cookie|set_cookie|set-cookie|private_key|client_secret|session_id|ssn|credit_card|card_number|cvv|email|phone|mobile)($|[._-])/i;

const INLINE_PATTERNS: Array<[RegExp, string]> = [
  [/\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi, `Bearer ${REDACTED}`],
  [/\bBasic\s+[A-Za-z0-9+/=]{8,}/gi, `Basic ${REDACTED}`],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, REDACTED],
  [/\biq[ks]_[A-Za-z0-9_-]{12,}\b/g, REDACTED],
  [/\bsk-[A-Za-z0-9_-]{16,}\b/g, REDACTED],
  [
    /((?:password|passwd|secret|token|api_key|apikey|authorization)\s*[=:]\s*)([^\s,;'"&]+)/gi,
    `$1${REDACTED}`,
  ],
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, REDACTED],
  [/\b\d{3}-\d{2}-\d{4}\b/g, REDACTED],
  [/\b(?:\d[ -]*?){13,19}\b/g, REDACTED],
];

/** Environment-style names such as DB_PASSWORD or paymentApiKey. */
export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(key) || SENSITIVE_KEY_PATTERN.test(key.replace(/([a-z0-9])([A-Z])/g, '$1_$2'));
}

export function redactText(input: string): string {
  let out = input;
  for (const [pattern, replacement] of INLINE_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

export function redactUnknown(value: unknown, depth = 0): unknown {
  if (depth > 8) return REDACTED;
  if (typeof value === 'string') {
    return redactText(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactUnknown(item, depth + 1));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isSensitiveKey(k)) {
        out[k] = REDACTED;
      } else {
        out[k] = redactUnknown(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}

export function redactTelemetryPayload(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return redactUnknown(raw);
  }
  const obj = { ...(raw as Record<string, unknown>) };
  if (typeof obj.message === 'string') {
    obj.message = redactText(obj.message);
  }
  if (obj.attributes && typeof obj.attributes === 'object') {
    obj.attributes = redactUnknown(obj.attributes);
  }
  for (const key of Object.keys(obj)) {
    if (key !== 'message' && key !== 'attributes' && SENSITIVE_KEY_PATTERN.test(key)) {
      obj[key] = REDACTED;
    }
  }
  return obj;
}
