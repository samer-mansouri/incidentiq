import { createAdapterServer, loadAdapterConfig } from './server.js';

const config = loadAdapterConfig();
const server = createAdapterServer(config);

server.listen(config.port, '0.0.0.0', () => {
  console.log(
    JSON.stringify({
      level: 'info',
      service: 'telemetry-adapter',
      message: `Listening on 0.0.0.0:${config.port}`,
    }),
  );
});
