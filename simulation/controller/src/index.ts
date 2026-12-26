import { createLogger, flushAllSpanRecorders } from '@incidentiq/sim-shared';
import { createControllerServer } from './app.js';
import { createBenchmarkPool, PgBenchmarkStore } from './benchmark-store.js';

const port = Number(process.env.PORT ?? 4200);
const appEnv = process.env.APP_ENV ?? 'simulation';
const paymentUrl = process.env.SIM_PAYMENT_URL ?? 'http://sim-payment:4103';
const inventoryUrl = process.env.SIM_INVENTORY_URL ?? 'http://sim-inventory:4102';
const orderUrl = process.env.SIM_ORDER_URL ?? 'http://sim-order:4104';
const authUrl = process.env.SIM_AUTH_URL ?? 'http://sim-auth:4101';
const jwtSecret =
  process.env.JWT_ACCESS_SECRET ?? 'change-me-local-jwt-access-secret-min-32-chars';
const staticOperatorToken = process.env.DEMO_OPERATOR_TOKEN;
const defaultSeed = Number(process.env.SIMULATOR_SEED ?? 42);

const logger = createLogger('sim-controller');
const pool = createBenchmarkPool(process.env.DATABASE_URL_BENCHMARK);
const store = new PgBenchmarkStore(pool);

const controller = createControllerServer({
  store,
  logger,
  paymentUrl,
  inventoryUrl,
  orderUrl,
  authUrl,
  appEnv,
  jwtSecret,
  staticOperatorToken,
  defaultSeed
});

controller.server.listen(port, '0.0.0.0', () => {
  logger.info('sim-controller listening', undefined, { port, app_env: appEnv });
});

async function shutdown() {
  await Promise.all([controller.close(), flushAllSpanRecorders()]);
  process.exit(0);
}

process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
