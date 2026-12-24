import { HttpStatus, Injectable } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import * as jwt from 'jsonwebtoken';
import { AuditService } from '../audit/audit.service';
import { ApiException } from '../common/api-exception';
import { loadConfig } from '../config/env';
import { DatabaseService } from '../database/database.service';
import { verifyPassword } from './password';
import { RateLimiterService } from './rate-limiter.service';

interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  status: string;
}

interface RefreshSessionRow {
  id: string;
  user_id: string;
  expires_at: string;
  revoked_at: string | null;
  email: string;
  user_status: string;
}

interface MembershipRow {
  workspace_id: string;
  role: string;
  capabilities: string[];
}

export interface TokenPairResponse {
  access_token: string;
  refresh_token: string;
  token_type: 'Bearer';
  expires_in: number;
  user: {
    id: string;
    email: string;
  };
}

function hashToken(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

@Injectable()
export class AuthService {
  private readonly accessSecret: string;
  private readonly accessTtlSeconds: number;
  private readonly refreshTtlSeconds: number;

  constructor(
    private readonly db: DatabaseService,
    private readonly rateLimiter: RateLimiterService,
    private readonly auditService: AuditService,
  ) {
    const config = loadConfig();
    this.accessSecret = config.jwtAccessSecret;
    this.accessTtlSeconds = config.jwtAccessTtlSeconds;
    this.refreshTtlSeconds = config.jwtRefreshTtlSeconds;
  }

  private signAccessToken(userId: string, email: string): string {
    return jwt.sign(
      { sub: userId, email, type: 'access' },
      this.accessSecret,
      { algorithm: 'HS256', expiresIn: this.accessTtlSeconds },
    );
  }

  private generateRefreshToken(): string {
    return randomBytes(48).toString('base64url');
  }

  async login(
    emailRaw: unknown,
    passwordRaw: unknown,
    clientIp: string,
  ): Promise<TokenPairResponse> {
    if (
      typeof emailRaw !== 'string' ||
      typeof passwordRaw !== 'string' ||
      !emailRaw.trim() ||
      !passwordRaw
    ) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'Email and password are required',
      );
    }

    const email = emailRaw.trim().toLowerCase();
    this.rateLimiter.checkLoginAttempt(`${clientIp}:${email}`);

    const userRes = await this.db.query<UserRow>(
      `SELECT id, email, password_hash, status
       FROM platform.users
       WHERE lower(email) = $1
       LIMIT 1`,
      [email],
    );
    const user = userRes.rows[0];
    if (!user || user.status !== 'active') {
      throw new ApiException(
        HttpStatus.UNAUTHORIZED,
        'INVALID_CREDENTIALS',
        'Invalid email or password',
      );
    }

    const valid = await verifyPassword(passwordRaw, user.password_hash);
    if (!valid) {
      throw new ApiException(
        HttpStatus.UNAUTHORIZED,
        'INVALID_CREDENTIALS',
        'Invalid email or password',
      );
    }

    const refreshToken = this.generateRefreshToken();
    const tokenHash = hashToken(refreshToken);
    const expiresAt = new Date(Date.now() + this.refreshTtlSeconds * 1000);

    await this.db.query(
      `INSERT INTO platform.refresh_sessions (user_id, token_hash, expires_at)
       VALUES ($1, $2, $3)`,
      [user.id, tokenHash, expiresAt.toISOString()],
    );

    await this.auditService.recordEvent({
      actorId: user.id,
      actorType: 'user',
      action: 'auth.login',
      resourceType: 'user',
      resourceId: user.id,
    });

    return {
      access_token: this.signAccessToken(user.id, user.email),
      refresh_token: refreshToken,
      token_type: 'Bearer',
      expires_in: this.accessTtlSeconds,
      user: {
        id: user.id,
        email: user.email,
      },
    };
  }

  async refresh(refreshTokenRaw: unknown): Promise<TokenPairResponse> {
    if (typeof refreshTokenRaw !== 'string' || !refreshTokenRaw.trim()) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'refresh_token is required',
      );
    }

    const tokenHash = hashToken(refreshTokenRaw.trim());

    return this.db.withTransaction(async (client) => {
      const sessionRes = await client.query<RefreshSessionRow>(
        `SELECT rs.id, rs.user_id, rs.expires_at, rs.revoked_at, u.email, u.status AS user_status
         FROM platform.refresh_sessions rs
         JOIN platform.users u ON u.id = rs.user_id
         WHERE rs.token_hash = $1
         LIMIT 1`,
        [tokenHash],
      );

      const session = sessionRes.rows[0];
      if (!session) {
        throw new ApiException(
          HttpStatus.UNAUTHORIZED,
          'INVALID_REFRESH_TOKEN',
          'Refresh token is invalid',
        );
      }

      if (session.revoked_at !== null) {
        // Token reuse detected: revoke all active sessions for this user
        await client.query(
          `UPDATE platform.refresh_sessions
           SET revoked_at = now()
           WHERE user_id = $1 AND revoked_at IS NULL`,
          [session.user_id],
        );
        throw new ApiException(
          HttpStatus.UNAUTHORIZED,
          'TOKEN_REVOKED',
          'Refresh token has been revoked',
        );
      }

      if (
        new Date(session.expires_at).getTime() <= Date.now() ||
        session.user_status !== 'active'
      ) {
        throw new ApiException(
          HttpStatus.UNAUTHORIZED,
          'TOKEN_EXPIRED',
          'Refresh token is expired or user is inactive',
        );
      }

      const revokeRes = await client.query(
        `UPDATE platform.refresh_sessions
         SET revoked_at = now()
         WHERE id = $1 AND revoked_at IS NULL`,
        [session.id],
      );
      if ((revokeRes.rowCount ?? 0) === 0) {
        throw new ApiException(
          HttpStatus.UNAUTHORIZED,
          'TOKEN_REVOKED',
          'Refresh token has already been rotated',
        );
      }

      const nextRefreshToken = this.generateRefreshToken();
      const nextTokenHash = hashToken(nextRefreshToken);
      const nextExpiresAt = new Date(
        Date.now() + this.refreshTtlSeconds * 1000,
      );

      await client.query(
        `INSERT INTO platform.refresh_sessions (user_id, token_hash, expires_at)
         VALUES ($1, $2, $3)`,
        [session.user_id, nextTokenHash, nextExpiresAt.toISOString()],
      );

      return {
        access_token: this.signAccessToken(session.user_id, session.email),
        refresh_token: nextRefreshToken,
        token_type: 'Bearer',
        expires_in: this.accessTtlSeconds,
        user: {
          id: session.user_id,
          email: session.email,
        },
      };
    });
  }

  async logout(refreshTokenRaw: unknown, userId?: string): Promise<void> {
    if (typeof refreshTokenRaw === 'string' && refreshTokenRaw.trim()) {
      const tokenHash = hashToken(refreshTokenRaw.trim());
      await this.db.query(
        `UPDATE platform.refresh_sessions
         SET revoked_at = now()
         WHERE token_hash = $1 AND revoked_at IS NULL`,
        [tokenHash],
      );
    } else if (userId) {
      await this.db.query(
        `UPDATE platform.refresh_sessions
         SET revoked_at = now()
         WHERE user_id = $1 AND revoked_at IS NULL`,
        [userId],
      );
    }
  }

  async getMe(userId: string): Promise<{
    id: string;
    email: string;
    status: string;
    memberships: MembershipRow[];
  }> {
    const userRes = await this.db.query<{
      id: string;
      email: string;
      status: string;
    }>(
      `SELECT id, email, status
       FROM platform.users
       WHERE id = $1
       LIMIT 1`,
      [userId],
    );
    const user = userRes.rows[0];
    if (!user || user.status !== 'active') {
      throw new ApiException(
        HttpStatus.UNAUTHORIZED,
        'UNAUTHORIZED',
        'User not found or inactive',
      );
    }

    const membershipsRes = await this.db.query<MembershipRow>(
      `SELECT workspace_id, role, capabilities
       FROM platform.memberships
       WHERE user_id = $1
       ORDER BY created_at ASC`,
      [userId],
    );

    return {
      id: user.id,
      email: user.email,
      status: user.status,
      memberships: membershipsRes.rows,
    };
  }
}
