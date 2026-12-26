import {
  createLogger,
  createSimPool,
  flushAllSpanRecorders,
  seedSimulationData
} from '@incidentiq/sim-shared';
import { createAuthServer } from './app.js';

const port = Number(process.env.PORT ?? 4101);
const sessionCacheUrl = process.env.SESSION_CACHE_URL;
const logger = createLogger('sim-auth');
const db = createSimPool();

try {
  await seedSimulationData(db);
} catch {
  logger.warn('Startup seed skipped or deferred');
}

const server = createAuthServer({ db, logger, sessionCacheUrl });
server.listen(port, '0.0.0.0', () => {
  logger.info('sim-auth listening', undefined, {
    port,
    cache_backend: sessionCacheUrl ? 'redis' : 'memory'
  });
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    server.close(() => {
      void Promise.all([db.end(), flushAllSpanRecorders()]).finally(() => process.exit(0));
    });
  });
}
