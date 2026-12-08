import type { AddressInfo } from 'node:net';
import { createApp } from './app.js';
import { loadConfig, loadEnv, networkInfo } from './config.js';

loadEnv();
const lanStartup = process.argv.includes('--lan', 2);
const config = loadConfig(process.env, { lanStartup });
const { app, store, bootstrap } = createApp(config);
await app.listen({ host: config.HOST, port: config.PORT });
const initialized = Boolean(store.get('SELECT 1 FROM credentials'));
if (lanStartup) {
  const { port } = app.server.address() as AddressInfo;
  const { localUrls, deviceUrls, lanBound } = networkInfo(config, port);
  process.stdout.write('\nLocalShare is ready.\n');
  if (localUrls.length) process.stdout.write(`On this computer\n  ${localUrls.join('\n  ')}\n`);
  if (deviceUrls.length) {
    process.stdout.write(`Other devices on your network\n  ${deviceUrls.join('\n  ')}\n`);
    process.stdout.write('Open an address from the same Wi-Fi or Ethernet network.\n');
  } else {
    process.stdout.write(
      lanBound
        ? 'No network address to share. Check the network connection and PUBLIC_URL.\n'
        : 'LAN access is disabled. Check HOST and ALLOW_INSECURE_LAN in .env to enable it.\n',
    );
  }
  if (!initialized && localUrls.length)
    process.stdout.write('Create the PIN on this computer first, then use it on your other devices.\n');
  if (deviceUrls.some((url) => url.startsWith('http:')))
    process.stderr.write('LAN HTTP is unencrypted. Use only a trusted local network.\n');
}
if (!initialized) process.stdout.write(`LocalShare one-time bootstrap: ${bootstrap()}\n`);
if (!lanStartup && !config.tls && config.ALLOW_INSECURE_LAN)
  app.log.warn(
    'LAN HTTP enabled; PIN and files can be intercepted. Clipboard and PWA depend on browser security.',
  );
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.once(signal, () => {
    void app.close().catch(() => {
      process.exitCode = 1;
    });
  });
