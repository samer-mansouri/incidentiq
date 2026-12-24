export interface QueryResultRow {
  [column: string]: unknown;
}

export interface DbClient {
  query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    params?: unknown[],
  ): Promise<{ rows: T[] }>;
  release?(): void;
}

export interface DbPool {
  query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    params?: unknown[],
  ): Promise<{ rows: T[] }>;
  connect(): Promise<DbClient>;
}

export interface QueueEventEnvelope {
  event_id: string;
  event_type:
    | 'telemetry.normalize'
    | 'telemetry.index'
    | 'detector.evaluate'
    | 'incident.opened'
    | 'investigation.execute'
    | 'investigation.progress'
    | 'investigation.completed'
    | 'knowledge.index'
    | 'retention.cleanup'
    | 'deadletter.recorded';
  schema_version: 1;
  occurred_at: string;
  project_id: string;
  correlation_id: string;
  causation_id?: string | null;
  producer: string;
  payload_ref?: string | null;
  payload: Record<string, unknown>;
}

export interface QueueJobOptions {
  jobId: string;
  attempts: number;
  backoff: {
    type: 'exponential';
    delay: number;
  };
  removeOnComplete?: boolean | number;
  removeOnFail?: boolean | number;
}

export interface QueueDispatcher {
  enqueue(
    queueName: string,
    jobName: string,
    data: QueueEventEnvelope,
    options: QueueJobOptions,
  ): Promise<void>;
}
