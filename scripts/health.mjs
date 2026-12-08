import http from 'node:http';
import https from 'node:https';
import { readFileSync } from 'node:fs';

const secure = process.env.TLS_ENABLED === 'true';
const port = Number(process.env.PORT ?? 8443);
const hostname = process.env.TLS_HEALTH_HOST ?? 'localhost';
const connection = secure ? https : http;
const ca = secure ? readFileSync(process.env.TLS_CA_PATH ?? process.env.TLS_CERT_PATH) : undefined;
const host = process.env.PUBLIC_URL ? new URL(process.env.PUBLIC_URL).host : `localhost:${port}`;
const request = connection.get(
  {
    host: '127.0.0.1',
    port,
    servername: hostname,
    path: '/api/v1/health',
    headers: { host },
    ca,
    timeout: 4000,
  },
  (response) => {
    response.resume();
    if (response.statusCode !== 200) process.exitCode = 1;
  },
);
request.on('error', () => {
  process.exitCode = 1;
});
request.on('timeout', () => request.destroy());
