import { createApp } from './app.js';
import { loadConfig, loadEnv } from './config.js';

loadEnv();
const config = loadConfig();
const { app, store, bootstrap } = createApp(config);
await app.listen({ host: config.HOST, port: config.PORT });
if (!store.get('SELECT 1 FROM credentials'))
  process.stdout.write(`LocalShare one-time bootstrap: ${bootstrap()}\n`);
if (!config.tls && config.ALLOW_INSECURE_LAN)
  app.log.warn(
    'LAN HTTP enabled; PIN and files can be intercepted. Clipboard and PWA depend on browser security.',
  );
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.once(signal, () => {
    void app.close().catch(() => {
      process.exitCode = 1;
    });
  });
