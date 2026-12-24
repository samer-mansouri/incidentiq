import { HttpStatus, Injectable } from '@nestjs/common';
import { ApiException } from '../common/api-exception';
import { loadConfig } from '../config/env';

@Injectable()
export class RateLimiterService {
  private readonly hits = new Map<string, number[]>();
  private readonly maxAttempts: number;
  private readonly windowMs: number;

  constructor() {
    const config = loadConfig();
    this.maxAttempts = config.loginRateLimitMax;
    this.windowMs = config.loginRateLimitWindowMs;
  }

  checkLoginAttempt(key: string): void {
    const now = Date.now();
    const cutoff = now - this.windowMs;
    const timestamps = (this.hits.get(key) ?? []).filter((ts) => ts > cutoff);

    if (timestamps.length >= this.maxAttempts) {
      this.hits.set(key, timestamps);
      throw new ApiException(
        HttpStatus.TOO_MANY_REQUESTS,
        'RATE_LIMITED',
        'Too many login attempts. Please try again later.',
      );
    }

    timestamps.push(now);
    this.hits.set(key, timestamps);
  }

  reset(key?: string): void {
    if (key) {
      this.hits.delete(key);
    } else {
      this.hits.clear();
    }
  }
}
