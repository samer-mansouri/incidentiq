export interface AppConfig {
  port: number;
  databaseUrlPlatform: string;
  jwtAccessSecret: string;
  jwtAccessTtlSeconds: number;
  jwtRefreshTtlSeconds: number;
  loginRateLimitMax: number;
  loginRateLimitWindowMs: number;
  corsOrigin: string;
}

export function loadConfig(): AppConfig {
  const port = Number(process.env.API_PORT ?? process.env.PORT ?? 4000);
  const databaseUrlPlatform =
    process.env.DATABASE_URL_PLATFORM ??
    'postgresql://iq_platform:change-me-local-platform-only@127.0.0.1:5432/incidentiq?options=-csearch_path%3Dplatform';
  const jwtAccessSecret =
    process.env.JWT_ACCESS_SECRET ??
    'change-me-local-jwt-access-secret-min-32-chars';
  const jwtAccessTtlSeconds = Number(process.env.JWT_ACCESS_TTL_SECONDS ?? 900);
  const jwtRefreshTtlSeconds = Number(
    process.env.JWT_REFRESH_TTL_SECONDS ?? 604800,
  );
  const loginRateLimitMax = Number(process.env.LOGIN_RATE_LIMIT_MAX ?? 10);
  const loginRateLimitWindowMs = Number(
    process.env.LOGIN_RATE_LIMIT_WINDOW_MS ?? 60000,
  );
  const corsOrigin = 
    process.env.CORS_ORIGIN ?? 'http://127.0.0.1:3000,http://localhost:3000';

  return {
    port,
    databaseUrlPlatform,
    jwtAccessSecret,
    jwtAccessTtlSeconds,
    jwtRefreshTtlSeconds,
    loginRateLimitMax,
    loginRateLimitWindowMs,
    corsOrigin,
  };
}
