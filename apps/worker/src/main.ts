import 'reflect-metadata';
import * as http from 'node:http';
import { NestFactory } from '@nestjs/core';
import { WorkerModule } from './worker.module';

async function bootstrap(): Promise<void> {
  const port = Number(process.env.WORKER_PORT ?? process.env.PORT ?? 4050);
  const app = await NestFactory.createApplicationContext(WorkerModule);
  app.enableShutdownHooks();

  const healthServer = http.createServer((req, res) => {
    if (req.url === '/health' || req.url === '/ready') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', service: 'worker' }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not Found' }));
  });

  await new Promise<void>((resolve) => {
    healthServer.listen(port, '0.0.0.0', () => resolve());
  });

  const shutdown = async () => {
    await new Promise<void>((resolve) => healthServer.close(() => resolve()));
    await app.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

void bootstrap();
