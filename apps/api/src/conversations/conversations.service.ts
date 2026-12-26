import { HttpStatus, Injectable } from '@nestjs/common';
import * as jwt from 'jsonwebtoken';
import { ApiException } from '../common/api-exception';
import { DatabaseService } from '../database/database.service';
import { redactText } from '../telemetry/redact';

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const MAX_QUESTION = 2000;
const MAX_MESSAGES = 60;
const DEADLINE_MS = 45_000;
const MAX_COST_USD = 0.02;

interface MessageRow {
  id: string;
  seq: number;
  role: 'user' | 'assistant';
  content: string;
  evidence: unknown[];
  tool_calls: unknown[];
  created_at: Date;
}

interface Answer {
  answer: string;
  evidence: unknown[];
  tool_calls: unknown[];
  usage: Record<string, unknown>;
}

const present = (m: MessageRow) => ({
  id: m.id, seq: Number(m.seq), role: m.role, content: m.content, evidence: m.evidence, tool_calls: m.tool_calls, created_at: new Date(m.created_at).toISOString(),
});
const COLUMNS = 'id, seq, role, content, evidence, tool_calls, created_at';

/** Questions about one incident. The engine answers them through the same scoped tools as an investigation. */
@Injectable()
export class ConversationsService {
  constructor(private readonly db: DatabaseService) {}

  async list(incidentId: string, projectId: string) {
    const res = await this.db.query<{ id: string; incident_id: string; created_at: Date }>(
      `SELECT id, incident_id, created_at FROM platform.conversations WHERE incident_id = $1 AND project_id = $2 ORDER BY created_at DESC LIMIT 50`,
      [incidentId, projectId],
    );
    return { items: res.rows.map((r) => ({ ...r, created_at: new Date(r.created_at).toISOString() })) };
  }

  async create(incidentId: string, projectId: string, userId: string) {
    // The conversation reads the window of the latest investigation, or the lifetime of the incident without one.
    const res = await this.db.query<{ id: string; incident_id: string; created_at: Date }>(
      `INSERT INTO platform.conversations (project_id, incident_id, input_window, created_by)
       SELECT i.project_id, i.id,
              COALESCE((SELECT inv.input_window FROM platform.investigations inv
                        WHERE inv.incident_id = i.id AND inv.project_id = i.project_id ORDER BY inv.attempt DESC LIMIT 1),
                       jsonb_build_object('start', to_jsonb(i.opened_at - interval '5 minutes'), 'end', to_jsonb(LEAST(i.last_seen_at, i.opened_at + interval '1 hour') + interval '1 minute'))),
              $3
       FROM platform.incidents i WHERE i.id = $1 AND i.project_id = $2
       RETURNING id, incident_id, created_at`,
      [incidentId, projectId, userId],
    );
    const row = res.rows[0];
    if (!row) throw new ApiException(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'Incident not found');
    return { ...row, created_at: new Date(row.created_at).toISOString() };
  }

  async messages(id: string, incidentId: string, projectId: string) {
    await this.assertConversation(id, incidentId, projectId);
    const res = await this.db.query<MessageRow>(
      `SELECT ${COLUMNS} FROM platform.conversation_messages WHERE conversation_id = $1 AND project_id = $2 ORDER BY seq`,
      [id, projectId],
    );
    return { items: res.rows.map(present) };
  }

  async ask(id: string, incidentId: string, projectId: string, content: unknown) {
    await this.assertConversation(id, incidentId, projectId);
    const question = typeof content === 'string' ? redactText(content.trim()) : '';
    if (!question || question.length > MAX_QUESTION) {
      throw new ApiException(HttpStatus.BAD_REQUEST, 'VALIDATION_ERROR', `A question must hold 1 to ${MAX_QUESTION} characters`);
    }
    const mode = process.env.AI_PROVIDER === 'openai' ? 'openai' : 'fixture';

    const { asked, history } = await this.db.withTransaction(async (client) => {
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [projectId]);
      const past = await client.query<MessageRow>(
        `SELECT ${COLUMNS} FROM platform.conversation_messages WHERE conversation_id = $1 AND project_id = $2 ORDER BY seq`,
        [id, projectId],
      );
      const last = past.rows[past.rows.length - 1];
      if (last?.role === 'user' && Date.now() - new Date(last.created_at).getTime() < DEADLINE_MS + 10_000) {
        throw new ApiException(HttpStatus.CONFLICT, 'ANSWER_PENDING', 'The previous question is still being answered');
      }
      if (past.rows.length >= MAX_MESSAGES) {
        throw new ApiException(HttpStatus.CONFLICT, 'CONVERSATION_FULL', 'This conversation is full. Start a new one');
      }
      if (mode === 'openai') await this.assertDailyBudget(client, projectId);
      const inserted = await client.query<MessageRow>(
        `INSERT INTO platform.conversation_messages (project_id, conversation_id, seq, role, content, token_usage)
         VALUES ($1, $2, $3, 'user', $4, $5::jsonb) RETURNING ${COLUMNS}`,
        // The reservation is replaced by the real cost, and stays when the outcome is unknown.
        [projectId, id, Number(last?.seq ?? 0) + 1, question, JSON.stringify({ reserved_usd: mode === 'openai' ? MAX_COST_USD : 0 })],
      );
      return { asked: inserted.rows[0]!, history: past.rows.slice(-6).map((m) => ({ role: m.role, content: m.content })) };
    });

    const answer = await this.callEngine({
      conversation_id: id, project_id: projectId, question, history, provider_mode: mode, deadline_ms: DEADLINE_MS, max_cost_usd: MAX_COST_USD,
    });
    const reply = await this.db.withTransaction(async (client) => {
      await client.query(`UPDATE platform.conversation_messages SET token_usage = NULL WHERE id = $1 AND project_id = $2`, [asked.id, projectId]);
      const res = await client.query<MessageRow>(
        `INSERT INTO platform.conversation_messages (project_id, conversation_id, seq, role, content, evidence, tool_calls, token_usage)
         VALUES ($1, $2, $3, 'assistant', $4, $5::jsonb, $6::jsonb, $7::jsonb) RETURNING ${COLUMNS}`,
        [projectId, id, Number(asked.seq) + 1, answer.answer, JSON.stringify(answer.evidence), JSON.stringify(answer.tool_calls), JSON.stringify(answer.usage)],
      );
      return res.rows[0]!;
    });
    return { user: present(asked), assistant: present(reply) };
  }

  private async assertConversation(id: string, incidentId: string, projectId: string) {
    const res = UUID.test(id)
      ? await this.db.query(`SELECT 1 FROM platform.conversations WHERE id = $1 AND incident_id = $2 AND project_id = $3`, [id, incidentId, projectId])
      : { rows: [] };
    if (res.rows.length === 0) throw new ApiException(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'Conversation not found');
  }

  private async assertDailyBudget(client: { query(sql: string, params: unknown[]): Promise<{ rows: unknown[] }> }, projectId: string) {
    const limit = Number(process.env.CONVERSATION_DAILY_BUDGET_USD ?? 0.1);
    const res = await client.query(
      `SELECT COALESCE(sum(COALESCE((token_usage->>'estimated_cost_usd')::numeric, 0) + COALESCE((token_usage->>'reserved_usd')::numeric, 0)), 0)::float8 AS spent
       FROM platform.conversation_messages WHERE project_id = $1 AND created_at > now() - interval '24 hours'`,
      [projectId],
    );
    if (Number((res.rows[0] as { spent: number }).spent) + MAX_COST_USD > limit) {
      throw new ApiException(HttpStatus.TOO_MANY_REQUESTS, 'BUDGET_EXHAUSTED', 'The daily budget for questions in this project is used up');
    }
  }

  /** Never retried: a lost answer may already have been paid for. */
  private async callEngine(body: Record<string, unknown>): Promise<Answer> {
    const secret = process.env.INTERNAL_SERVICE_JWT_SECRET;
    if (!secret) throw new ApiException(HttpStatus.INTERNAL_SERVER_ERROR, 'AUTH_MISCONFIGURED', 'Internal service JWT secret is not configured');
    const token = jwt.sign({ sub: 'platform-api', iss: 'incidentiq-platform-api', aud: 'ai-engine', role: 'platform-api', scope: 'conversations:answer' }, secret, {
      algorithm: 'HS256', expiresIn: 60,
    });
    let data: Partial<Answer>;
    try {
      const res = await fetch(`${(process.env.AI_ENGINE_URL ?? 'http://127.0.0.1:5000').replace(/\/+$/, '')}/internal/v1/conversations/answer`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(DEADLINE_MS + 5000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      data = (await res.json()) as Partial<Answer>;
    } catch {
      throw new ApiException(HttpStatus.BAD_GATEWAY, 'ANSWER_UNAVAILABLE', 'The question could not be answered. Ask it again in a minute');
    }
    if (typeof data.answer !== 'string' || !Array.isArray(data.evidence) || !Array.isArray(data.tool_calls)) {
      throw new ApiException(HttpStatus.BAD_GATEWAY, 'ANSWER_UNAVAILABLE', 'The answer had an unexpected shape');
    }
    return { answer: redactText(data.answer).slice(0, 8000), evidence: data.evidence.slice(0, 20), tool_calls: data.tool_calls.slice(0, 20), usage: data.usage ?? {} };
  }
}
