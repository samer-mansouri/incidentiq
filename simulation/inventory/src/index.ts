import {
  createLogger,
  createSimPool,
  flushAllSpanRecorders,
  seedSimulationData
} from '@incidentiq/sim-shared';
import { createInventoryServer } from './app.js';

const port = Number(process.env.PORT ?? 4102);
const logger = createLogger('sim-inventory');
const db = createSimPool();

try {
  await seedSimulationData(db);
} catch {
  logger.warn('Startup seed skipped or deferred');
}

const server = createInventoryServer({ db, logger });
server.listen(port, '0.0.0.0', () => {
  logger.info('sim-inventory listening', undefined, { port });
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    server.close(() => {
      void Promise.all([db.end(), flushAllSpanRecorders()]).finally(() => process.exit(0));
    });
  });
}
