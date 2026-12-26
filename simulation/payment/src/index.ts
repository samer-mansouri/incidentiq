import { createLogger, flushAllSpanRecorders } from '@incidentiq/sim-shared';
import { createPaymentServer } from './app.js';

const port = Number(process.env.PORT ?? 4103);
const logger = createLogger('sim-payment');

const server = createPaymentServer({ logger });
server.listen(port, '0.0.0.0', () => {
  logger.info('sim-payment listening', undefined, { port });
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    server.close(() => {
      void flushAllSpanRecorders().finally(() => process.exit(0));
    });
  });
}
