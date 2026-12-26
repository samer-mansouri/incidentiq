export class InvestigationCancelledError extends Error {
  constructor(message = 'Investigation was cancelled') {
    super(message);
    this.name = 'InvestigationCancelledError';
  }
}

export interface RetryExecuteOptions {
  url: string;
  headers: Record<string, string>;
  body: string;
  deadlineMs: number;
  maxRetries?: number;
  baseDelayMs?: number;
  /** Whether a request whose outcome is unknown may be sent again. Defaults to true. */
  retryLostAnswers?: boolean;
  isCancelled?: () => Promise<boolean>;
}

function isTransientStatus(status: number): boolean {
  return status === 429 || status === 502 || status === 503 || status === 504;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function executeAiEngineWithRetry(
  opts: RetryExecuteOptions,
): Promise<{ response: Response; attempts: number }> {
  const maxRetries = opts.maxRetries ?? 2;
  const baseDelayMs = opts.baseDelayMs ?? 250;
  const deadlineAt = Date.now() + opts.deadlineMs;

  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (opts.isCancelled && (await opts.isCancelled())) {
      throw new InvestigationCancelledError();
    }

    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) {
      throw new Error(`Investigation exceeded deadline of ${opts.deadlineMs}ms`);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remainingMs);

    try {
      const response = await fetch(opts.url, {
        method: 'POST',
        headers: opts.headers,
        body: opts.body,
        signal: controller.signal,
      });

      if (response.ok) {
        return { response, attempts: attempt + 1 };
      }

      const text = await response.text().catch(() => '');
      const err = new Error(
        `AI Engine returned HTTP ${response.status}: ${text.slice(0, 500)}`,
      );

      if (!isTransientStatus(response.status) || attempt === maxRetries) {
        throw err;
      }

      lastError = err;
    } catch (err) {
      if (err instanceof InvestigationCancelledError) {
        throw err;
      }
      if (err instanceof Error && err.message.startsWith('AI Engine returned HTTP 4')) {
        throw err;
      }
      lastError = err;
      const refused = err instanceof Error && err.message.startsWith('AI Engine returned HTTP');
      const neverSent = (err as { cause?: { code?: string } })?.cause?.code === 'ECONNREFUSED';
      if (attempt === maxRetries || (opts.retryLostAnswers === false && !refused && !neverSent)) {
        throw err;
      }
    } finally {
      clearTimeout(timer);
    }

    if (opts.isCancelled && (await opts.isCancelled())) {
      throw new InvestigationCancelledError();
    }

    const delayMs = Math.min(baseDelayMs * Math.pow(2, attempt), 2000);
    const remainingAfter = deadlineAt - Date.now();
    if (remainingAfter <= delayMs) {
      throw lastError instanceof Error
        ? lastError
        : new Error('Investigation deadline exhausted during retry backoff');
    }
    await sleep(delayMs);
  }

  throw lastError instanceof Error
    ? lastError
    : new Error('Investigation execution failed after retries');
}
