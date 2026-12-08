import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { resolve } from 'node:path';

const [origin, output, providedName] = process.argv.slice(2);
if (!origin || !output)
  throw new Error(
    'Usage: pnpm backup https://server:8443 backup.zip [device-name]; provide PIN via stdin',
  );
const base = new URL(origin);
if (base.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname))
  throw new Error('Remote backup requires HTTPS');
if (process.stdin.isTTY)
  throw new Error('Provide PIN via standard input from a private file or secret prompt');
let pin = '';
for await (const chunk of process.stdin) {
  pin += chunk;
  if (pin.length > 32) throw new Error('Invalid PIN length');
}
pin = pin.trim();
if (!/^\d{6,12}$/.test(pin)) throw new Error('Invalid PIN');
const root = new URL('/api/v1/', base),
  headers = { 'Content-Type': 'application/json', Origin: base.origin };
const login = await fetch(new URL('auth/login', root), {
  method: 'POST',
  headers,
  body: JSON.stringify({ name: providedName ?? 'Backup CLI', pin }),
});
if (!login.ok) throw new Error('Login failed (' + login.status + ')');
pin = '';
const authorization = {
  ...headers,
  Cookie: login.headers.get('set-cookie').split(';')[0],
  'X-CSRF-Token': (await login.json()).csrf,
};
try {
  const response = await fetch(new URL('backup/export', root), {
    method: 'POST',
    headers: authorization,
  });
  if (!response.ok || !response.body) throw new Error('Backup failed (' + response.status + ')');
  await pipeline(
    Readable.fromWeb(response.body),
    createWriteStream(resolve(output), { flags: 'wx', mode: 0o600 }),
  );
} finally {
  await fetch(new URL('auth/logout', root), { method: 'POST', headers: authorization });
}
