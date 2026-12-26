import { createLogger, flushAllSpanRecorders } from '@incidentiq/sim-shared';
import { createGatewayServer } from './app.js';

const port = Number(process.env.PORT ?? 4100);
const authUrl = process.env.AUTH_SERVICE_URL ?? 'http://127.0.0.1:4101';
const inventoryUrl = process.env.INVENTORY_SERVICE_URL ?? 'http://127.0.0.1:4102';
const orderUrl = process.env.ORDER_SERVICE_URL ?? 'http://127.0.0.1:4104';

const logger = createLogger('sim-gateway');
const server = createGatewayServer({ logger, authUrl, inventoryUrl, orderUrl });

server.listen(port, '0.0.0.0', () => {
  logger.info('sim-gateway listening', undefined, { port });
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    server.close(() => {
      void flushAllSpanRecorders().finally(() => process.exit(0));
    });
  });
}
