import { createLogger, createSimPool, seedSimulationData } from '@incidentiq/sim-shared';
import { createAuthServer } from './app.js';

const port = Number(process.env.PORT ?? 4101);
const logger = createLogger('sim-auth');
const db = createSimPool();

try {
  await seedSimulationData(db);
} catch {
  logger.warn('Startup seed skipped or deferred');
}

const server = createAuthServer({ db, logger });
server.listen(port, '0.0.0.0', () => {
  logger.info('sim-auth listening', undefined, { port });
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    server.close(() => {
      void db.end().finally(() => process.exit(0));
    });
  });
}
