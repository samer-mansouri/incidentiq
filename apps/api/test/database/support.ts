import { randomBytes, randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import * as jwt from 'jsonwebtoken';
import { AppModule } from '../../src/app.module';
import { ApiErrorFilter } from '../../src/common/api-error.filter';
import { loadConfig } from '../../src/config/env';
import { DatabaseService } from '../../src/database/database.service';
import { hashKey } from '../../src/infrastructure/source-key.guard';

export const SECRET = 'database-suite-internal-secret-0123456789';
const T0 = Date.parse('2026-01-15T12:00:00.000Z');
export const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();
export const hex = (bytes: number) => randomBytes(bytes).toString('hex');

export interface Tenant {
  workspace: string; project: string; user: string; userToken: string; incident: string; investigation: string; ingestKey: string;
}

export async function createTenant(db: DatabaseService, name: string): Promise<Tenant> {
  const [workspace, project, user, incident, investigation, alert] = Array.from({ length: 6 }, () => randomUUID()) as [string, string, string, string, string, string];
  const ingestKey = `iqk_${hex(16)}`;
  const email = `${name}-${user}@example.com`;
  await db.query(`INSERT INTO platform.workspaces (id, name) VALUES ($1, $2)`, [workspace, name]);
  await db.query(`INSERT INTO platform.users (id, email, password_hash) VALUES ($1, $2, 'unused')`, [user, email]);
  await db.query(`INSERT INTO platform.memberships (user_id, workspace_id, role) VALUES ($1, $2, 'admin')`, [user, workspace]);
  await db.query(`INSERT INTO platform.projects (id, workspace_id, name, slug, environment) VALUES ($1, $2, $3, $3, 'test')`, [project, workspace, name]);
  await db.query(`INSERT INTO platform.services (project_id, slug, display_name, environment, dependencies) VALUES ($1, 'orders', 'Orders', 'test', '{billing}')`, [project]);
  await db.query(`INSERT INTO platform.ingestion_keys (project_id, name, key_prefix, key_hash) VALUES ($1, 'k', 'iqk_', $2)`, [project, hashKey(ingestKey)]);
  await db.query(`INSERT INTO platform.incidents (id, project_id, fingerprint, title, state, severity, origin) VALUES ($1, $2, $3, 'Orders failing', 'OPEN', 'high', 'detector')`, [incident, project, incident]);
  await db.query(`INSERT INTO platform.alerts (id, project_id, alert_key, fingerprint, severity, summary, evidence) VALUES ($1, $2, $3, 'f', 'high', 's', $4::jsonb)`, [alert, project, alert, JSON.stringify({ window_start: at(0) })]);
  await db.query(`INSERT INTO platform.incident_alerts (project_id, incident_id, alert_id) VALUES ($1, $2, $3)`, [project, incident, alert]);
  await db.query(
    `INSERT INTO platform.investigations (id, project_id, incident_id, attempt, state, config_hash, input_window) VALUES ($1, $2, $3, 1, 'RUNNING', 'h', $4::jsonb)`,
    [investigation, project, incident, JSON.stringify({ start: at(-300), end: at(60) })],
  );
  const userToken = jwt.sign({ sub: user, email, type: 'access' }, loadConfig().jwtAccessSecret, { algorithm: 'HS256', expiresIn: 900 });
  return { workspace, project, user, userToken, incident, investigation, ingestKey };
}

export async function startApp() {
  process.env.INTERNAL_SERVICE_JWT_SECRET = SECRET;
  delete process.env.PROMETHEUS_URL;
  const ref = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = ref.createNestApplication<NestExpressApplication>();
  app.useBodyParser('json', { limit: '2mb' });
  app.useGlobalFilters(new ApiErrorFilter());
  await app.init();
  return { app, db: app.get(DatabaseService) };
}

export async function stopApp(app: NestExpressApplication, db: DatabaseService, tenants: Array<Tenant | undefined>) {
  for (const t of tenants) {
    if (!t) continue;
    await db.query(`DELETE FROM platform.incidents WHERE project_id = $1`, [t.project]);
    await db.query(`DELETE FROM platform.audit_events WHERE project_id = $1`, [t.project]).catch(() => undefined);
    await db.query(`DELETE FROM platform.event_sources WHERE project_id = $1`, [t.project]);
    await db.query(`DELETE FROM platform.workspaces WHERE id = $1`, [t.workspace]).catch(() => undefined);
  }
  await app?.close();
}
