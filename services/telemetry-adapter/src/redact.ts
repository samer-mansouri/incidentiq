export const REDACTED = '[REDACTED]';

const SENSITIVE_KEY_PATTERN =
  /(^|[._-])(password|passwd|pwd|secret|token|access_token|refresh_token|id_token|api_key|apikey|authorization|auth|cookie|set_cookie|set-cookie|private_key|client_secret|session_id|ssn|credit_card|card_number|cvv|email|phone|mobile)($|[._-])/i;

const INLINE_PATTERNS: Array<[RegExp, string]> = [
  [/\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi, `Bearer ${REDACTED}`],
  [/\bBasic\s+[A-Za-z0-9+/=]{8,}/gi, `Basic ${REDACTED}`],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, REDACTED],
  [/\biqk_[A-Za-z0-9_-]{12,}\b/g, REDACTED],
  [/\bsk-[A-Za-z0-9_-]{16,}\b/g, REDACTED],
  [
    /((?:password|passwd|secret|token|api_key|apikey|authorization)\s*[=:]\s*)([^\s,;'"&]+)/gi,
    `$1${REDACTED}`,
  ],
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, REDACTED],
  [/\b\d{3}-\d{2}-\d{4}\b/g, REDACTED],
  [/\b(?:\d[ -]*?){13,19}\b/g, REDACTED],
];

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(key);
}

export function redactText(input: string): string {
  let out = input;
  for (const [pattern, replacement] of INLINE_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

export type PrimitiveAttribute = string | number | boolean | null;

export function redactAttributes(
  attrs: Record<string, PrimitiveAttribute>,
): Record<string, PrimitiveAttribute> {
  const result: Record<string, PrimitiveAttribute> = {};
  for (const [key, value] of Object.entries(attrs)) {
    if (isSensitiveKey(key)) {
      result[key] = REDACTED;
    } else if (typeof value === 'string') {
      result[key] = redactText(value);
    } else {
      result[key] = value;
    }
  }
  return result;
}
