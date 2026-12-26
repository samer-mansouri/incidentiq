import { Injectable, Logger } from '@nestjs/common';
import * as fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import * as path from 'node:path';

interface ArtifactMetadata {
  generation_model?: string;
  embedding_model?: string;
  application_version?: string;
}

export interface EvaluationItem {
  artifact: string;
  run: { id: string; started_at: string } & Record<string, unknown>;
  result: Record<string, unknown> | null;
  retrieval_comparison: Record<string, unknown> | null;
  cost_status: string | null;
  generation_model: string | null;
  embedding_model: string | null;
  application_version: string | null;
}

function findResultsDir(): string | null {
  if (process.env.EVALUATION_RESULTS_DIR) return process.env.EVALUATION_RESULTS_DIR;
  let dir = __dirname;
  for (let i = 0; i < 8; i++) {
    const candidate = path.join(dir, 'evaluations', 'results');
    if (existsSync(candidate)) return candidate;
    dir = path.dirname(dir);
  }
  return null;
}

/** Serves the versioned evaluation artifacts exactly as the harness recorded them. */
@Injectable()
export class EvaluationsService {
  private readonly logger = new Logger(EvaluationsService.name);

  async list(): Promise<{ items: EvaluationItem[] }> {
    const dir = findResultsDir();
    if (!dir) return { items: [] };

    const metadata = await this.readJson<Record<string, ArtifactMetadata>>(
      path.join(dir, 'index.json'),
    );
    const names = (await fs.readdir(dir)).filter((n) => n.endsWith('.json') && n !== 'index.json');
    const items: EvaluationItem[] = [];
    for (const name of names) {
      const raw = await this.readJson<Record<string, unknown>>(path.join(dir, name));
      const run = raw?.evaluation_run as EvaluationItem['run'] | undefined;
      if (!raw || !run?.id) continue;
      const comparison = raw.retrieval_comparison as Record<string, unknown> | undefined;
      const summary = Object.fromEntries(
        Object.entries(comparison ?? {}).filter(([key]) => key !== 'per_query'),
      );
      const meta = metadata?.[name];
      items.push({
        artifact: name,
        run,
        result: (raw.evaluation_result as Record<string, unknown>) ?? null,
        retrieval_comparison: comparison ? summary : null,
        cost_status:
          ((raw.cost_report as Record<string, unknown> | undefined)?.cost_status as string) ?? null,
        generation_model: meta?.generation_model ?? null,
        embedding_model: meta?.embedding_model ?? null,
        application_version: meta?.application_version ?? null,
      });
    }
    items.sort((a, b) => b.run.started_at.localeCompare(a.run.started_at));
    return { items };
  }

  /** Strategy comparisons on identical incidents, as the scorer wrote them to results/matched. */
  async comparisons(): Promise<{ items: Array<Record<string, unknown>> }> {
    const root = findResultsDir();
    const dir = root && path.join(root, 'matched');
    if (!dir || !existsSync(dir)) return { items: [] };
    const items: Array<Record<string, unknown>> = [];
    for (const name of (await fs.readdir(dir)).filter((n) => n.endsWith('.summary.json'))) {
      const summary = await this.readJson<Record<string, unknown>>(path.join(dir, name));
      if (summary && Array.isArray(summary.strategies)) items.push({ id: name.replace(/\.summary\.json$/, ''), ...summary });
    }
    items.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    return { items };
  }

  private async readJson<T>(file: string): Promise<T | null> {
    try {
      return JSON.parse(await fs.readFile(file, 'utf8')) as T;
    } catch (err) {
      this.logger.warn(`Skipping evaluation file ${path.basename(file)}: ${(err as Error).name}`);
      return null;
    }
  }
}
