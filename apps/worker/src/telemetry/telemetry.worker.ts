import {
  TELEMETRY_QUEUE_NAME,
  type TelemetryJob,
  TelemetryProcessor,
} from './telemetry-processor';

export interface BullMqWorkerLike {
  on(
    event: 'failed',
    listener: (job: TelemetryJob | undefined, err: Error) => void | Promise<void>,
  ): unknown;
  close(): Promise<void>;
}

export type WorkerFactory = (
  queueName: string,
  processor: (job: TelemetryJob) => Promise<unknown>,
) => BullMqWorkerLike;

export function createTelemetryWorker(
  processor: TelemetryProcessor,
  workerFactory: WorkerFactory,
): BullMqWorkerLike {
  const worker = workerFactory(TELEMETRY_QUEUE_NAME, async (job) =>
    processor.processJob(job),
  );

  worker.on('failed', async (job, err) => {
    if (!job) return;
    await processor.handleJobFailure(job, err);
  });

  return worker;
}
