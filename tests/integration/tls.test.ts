import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import https from 'node:https';
import { expect, it } from 'vitest';
import { createApp } from '../../apps/server/src/app.js';
import { loadConfig } from '../../apps/server/src/config.js';

it('serves same-origin HTTPS with a trusted SAN certificate and Secure session cookie', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ls-tls-'));
  const cert = join(root, 'tls.pem'),
    key = join(root, 'key.pem');
  let instance: ReturnType<typeof createApp> | undefined;
  try {
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-noenc',
        '-days',
        '1',
        '-subj',
        '/CN=localhost',
        '-addext',
        'subjectAltName=IP:127.0.0.1,DNS:localhost',
        '-keyout',
        key,
        '-out',
        cert,
      ],
      { stdio: 'ignore' },
    );
    instance = createApp(
      loadConfig({
        HOST: '127.0.0.1',
        PORT: '0',
        DATA_DIR: root,
        LOG_LEVEL: 'silent',
        TLS_ENABLED: 'true',
        TLS_CERT_PATH: cert,
        TLS_KEY_PATH: key,
        MIN_FREE_SPACE_MB: '0',
      }),
    );
    const url = await instance.app.listen({ host: '127.0.0.1', port: 0 });
    const origin = 'https://' + new URL(url).host,
      ca = await readFile(cert);
    const request = (path: string, data?: unknown) =>
      new Promise<{ status?: number; cookie?: string; body: string }>((resolve, reject) => {
        const body = data ? JSON.stringify(data) : undefined;
        const req = https.request(
          origin + '/api/v1' + path,
          {
            ca,
            method: body ? 'POST' : 'GET',
            headers: body
              ? {
                  Origin: origin,
                  'Content-Type': 'application/json',
                  'Content-Length': Buffer.byteLength(body),
                }
              : undefined,
          },
          (res) => {
            let response = '';
            res.setEncoding('utf8');
            res.on('data', (data) => {
              response += data;
            });
            res.on('end', () =>
              resolve({
                status: res.statusCode,
                cookie: res.headers['set-cookie']?.[0],
                body: response,
              }),
            );
          },
        );
        req.on('error', reject);
        req.end(body);
      });
    expect(await request('/health')).toMatchObject({ status: 200, body: '{"status":"ok"}' });
    const setup = await request('/setup/initialize', { pin: '139817', name: 'TLS' });
    expect(setup.status).toBe(201);
    expect(setup.cookie).toContain('; Secure');
  } finally {
    await instance?.app.close();
    await rm(root, { recursive: true, force: true });
  }
});
