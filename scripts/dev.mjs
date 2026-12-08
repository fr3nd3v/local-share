import { spawn } from 'node:child_process';
const windows = process.platform === 'win32';
const env = {
  ...process.env,
  PUBLIC_URL: 'http://127.0.0.1:3000',
  HOST: '127.0.0.1',
  PORT: '8443',
  TLS_ENABLED: 'false',
  NODE_ENV: 'development',
};
const bin = windows ? 'pnpm.cmd' : 'pnpm';
const backend = spawn(bin, ['exec', 'tsx', 'watch', 'apps/server/src/index.ts'], {
  env,
  stdio: 'inherit',
  shell: windows,
});
const frontend = spawn(bin, ['exec', 'vite', '--config', 'apps/web/vite.config.ts'], {
  env,
  stdio: 'inherit',
  shell: windows,
});
const stop = () => {
  backend.kill();
  frontend.kill();
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
for (const child of [backend, frontend])
  child.on('exit', (code) => {
    process.exitCode = code ?? 0;
    stop();
  });
