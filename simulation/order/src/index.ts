import { createLogger, createSimPool, seedSimulationData } from '@incidentiq/sim-shared';
import { createOrderServer } from './app.js';

const port = Number(process.env.PORT ?? 4104);
const inventoryUrl = process.env.INVENTORY_SERVICE_URL ?? 'http://127.0.0.1:4102';
const paymentUrl = process.env.PAYMENT_SERVICE_URL ?? 'http://127.0.0.1:4103';

const logger = createLogger('sim-order');
const db = createSimPool();

try {
  await seedSimulationData(db);
} catch {
  logger.warn('Startup seed skipped or deferred');
}

const server = createOrderServer({ db, logger, inventoryUrl, paymentUrl });
server.listen(port, '0.0.0.0', () => {
  logger.info('sim-order listening', undefined, { port });
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    server.close(() => {
      void db.end().finally(() => process.exit(0));
    });
  });
}
