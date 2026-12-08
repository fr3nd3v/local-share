import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { request as nativeRequest } from 'node:http';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { io, type Socket } from 'socket.io-client';
import { createApp } from '../../apps/server/src/app.js';
import { loadConfig } from '../../apps/server/src/config.js';
import { hash } from '../../apps/server/src/security.js';
import type {
  Attachment,
  Device,
  Feed,
  Identity,
  Item,
  Tag,
  Transfer,
} from '../../packages/shared/src/contracts.js';
import archiver from 'archiver';
import sharp from 'sharp';

type Client = { cookie: string; csrf: string; deviceId: string; sessionId: string };
const pin = '847264';
let dir: string, origin: string, instance: ReturnType<typeof createApp>;
const sockets: Socket[] = [];
async function launch() {
  instance = createApp(
    loadConfig({
      PORT: '0',
      DATA_DIR: dir,
      LOG_LEVEL: 'silent',
      MIN_FREE_SPACE_MB: '0',
      MAX_UPLOAD_SIZE_MB: '1',
      PUBLIC_URL: 'http://lan.test',
      ALLOW_INSECURE_LAN: 'true',
    }),
    { bootstrap: 'test-bootstrap' },
  );
  origin = await instance.app.listen({ host: '127.0.0.1', port: 0 });
}
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ls-integration-'));
  await launch();
});
afterEach(async () => {
  sockets.splice(0).forEach((socket) => socket.disconnect());
  await instance.app.close();
  await rm(dir, { recursive: true, force: true });
});
async function req(
  path: string,
  {
    client,
    method = 'GET',
    body,
    headers,
  }: { client?: Client; method?: string; body?: unknown; headers?: Record<string, string> } = {},
) {
  const requestHeaders = new Headers();
  if (method !== 'GET') requestHeaders.set('Origin', origin);
  if (client) {
    requestHeaders.set('Cookie', client.cookie);
    requestHeaders.set('X-CSRF-Token', client.csrf);
  }
  if (body !== undefined && !(body instanceof FormData))
    requestHeaders.set('Content-Type', 'application/json');
  for (const [name, value] of Object.entries(headers ?? {})) requestHeaders.set(name, value);
  return fetch(origin + '/api/v1' + path, {
    method,
    headers: requestHeaders,
    body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body),
    redirect: 'manual',
  });
}
async function authenticate(path = '/setup/initialize', name = 'Desktop', code = pin) {
  const response = await req(path, { method: 'POST', body: { name, pin: code, deviceType: 'desktop' } });
  expect(response.status).toBe(path.startsWith('/setup') ? 201 : 200);
  const identity = (await response.json()) as Identity;
  const cookie = response.headers.get('set-cookie')!;
  expect(cookie).toContain('HttpOnly');
  expect(cookie).toContain('SameSite=Lax');
  return { ...identity, cookie: cookie.split(';')[0] };
}
async function stage(
  client: Client,
  content: string | Uint8Array<ArrayBuffer>,
  name = 'Example.txt',
  mime = 'text/plain',
) {
  const form = new FormData();
  form.set('file', new Blob([content], { type: mime }), name);
  const response = await req('/files/upload', {
    method: 'POST',
    client,
    body: form,
    headers: { 'X-Upload-ID': randomUUID() },
  });
  expect(response.status).toBe(201);
  return (await response.json()) as Transfer;
}
async function create(client: Client, body: unknown, path = '/items') {
  const response = await req(path, { method: 'POST', client, body });
  expect(response.status).toBe(201);
  return (await response.json()) as Item;
}
async function feed(client: Client, query = '') {
  const result = await req('/items' + query, { client });
  expect(result.status).toBe(200);
  return result.json() as Promise<Feed>;
}
const archiveForm = (buffer: Uint8Array<ArrayBuffer>, restore = false) => {
  const form = new FormData();
  form.set('archive', new Blob([buffer]), 'backup.zip');
  if (restore) {
    form.set('pin', '956731');
    form.set('confirm', 'RESTORE');
  }
  return form;
};
async function zipWith(name: string) {
  const zip = archiver('zip');
  const chunks: Buffer[] = [];
  zip.on('data', (chunk) => chunks.push(chunk));
  zip.append('invalid', { name });
  await Promise.all([zip.finalize(), once(zip, 'end')]);
  return new Uint8Array(Buffer.concat(chunks));
}

describe('authentication and defensive boundaries', () => {
  it('guards bootstrap, origin, CSRF, private data and revoked sessions', async () => {
    const publicResponse = await instance.app.inject({
      url: '/api/v1/setup/initialize',
      method: 'POST',
      headers: { host: 'lan.test', origin: 'http://lan.test' },
      payload: { name: 'Mobile', pin },
    });
    expect(publicResponse.statusCode).toBe(403);
    const untrusted = await instance.app.inject({
      url: '/api/v1/setup/status',
      headers: { host: 'unexpected.test' },
    });
    expect(untrusted.statusCode).toBe(403);
    expect((await req('/health')).status).toBe(200);
    expect((await req('/items')).status).toBe(401);
    expect((await req('/files/' + randomUUID() + '/download')).status).toBe(401);
    const client = await authenticate();
    expect(instance.bootstrap()).toBe('');
    expect(
      instance.store.get<{ pin_hash: string }>('SELECT pin_hash FROM credentials')?.pin_hash,
    ).toMatch(/^scrypt:/);
    expect(
      instance.store.get<{ token_hash: string }>('SELECT token_hash FROM sessions')?.token_hash,
    ).toBe(hash(client.cookie.split('=')[1]));
    expect((await req('/setup/initialize', { method: 'POST', body: { pin, name: 'dup' } })).status).toBe(
      409,
    );
    expect(
      (
        await req('/items', {
          method: 'POST',
          client,
          headers: { Origin: 'http://untrusted.test' },
          body: { content: 'x' },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await req('/items', {
          method: 'POST',
          client,
          headers: { 'X-CSRF-Token': 'wrong' },
          body: { content: 'x' },
        })
      ).status,
    ).toBe(403);
    const peer = await authenticate('/auth/login', 'Phone');
    const device = await req('/devices/' + peer.deviceId, {
      client,
      method: 'PATCH',
      body: { name: 'Pocket' },
    });
    expect(((await device.json()) as Device).name).toBe('Pocket');
    expect((await req('/devices/' + peer.deviceId + '/revoke', { client, method: 'POST' })).status).toBe(
      204,
    );
    expect((await req('/items', { client: peer })).status).toBe(401);
    expect((await req('/devices/' + peer.deviceId, { client, method: 'DELETE' })).status).toBe(204);
    expect((await req('/auth/logout', { client, method: 'POST' })).status).toBe(204);
    expect((await req('/auth/session', { client })).status).toBe(401);
  });
  it('accepts the configured one-time bootstrap remotely, with expiry and PIN rate limits', async () => {
    const response = await instance.app.inject({
      url: '/api/v1/setup/initialize',
      method: 'POST',
      headers: { host: 'lan.test', origin: 'http://lan.test' },
      payload: { name: 'Mobile', pin, bootstrap: 'test-bootstrap' },
    });
    expect(response.statusCode).toBe(201);
    expect(
      (
        await instance.app.inject({
          url: '/api/v1/setup/initialize',
          method: 'POST',
          headers: { host: 'lan.test', origin: 'http://lan.test' },
          payload: { name: 'Other', pin, bootstrap: 'test-bootstrap' },
        })
      ).statusCode,
    ).toBe(409);
    const client = await authenticate('/auth/login');
    instance.store.run(
      'UPDATE sessions SET expires_at=? WHERE id=?',
      '2000-01-01T00:00:00.000Z',
      client.sessionId,
    );
    expect((await req('/auth/session', { client })).status).toBe(401);
    for (let i = 0; i < 5; i++)
      expect(
        (await req('/auth/login', { method: 'POST', body: { name: 'Device', pin: '123456' } })).status,
      ).toBe(401);
    expect((await req('/auth/login', { method: 'POST', body: { name: 'Device', pin } })).status).toBe(
      429,
    );
  });
  it('changes the PIN and revokes older sessions', async () => {
    const client = await authenticate();
    const peer = await authenticate('/auth/login');
    expect(
      (await req('/auth/change-pin', { client, method: 'POST', body: { pin, newPin: '956731' } }))
        .status,
    ).toBe(204);
    expect((await req('/auth/session', { client: peer })).status).toBe(401);
    expect((await req('/auth/session', { client })).status).toBe(200);
    await authenticate('/auth/login', 'Phone', '956731');
  });
});
describe('items, attached files and persistence', () => {
  it('paginates, combines filters, keeps versions, indexes Unicode and manages tags and notes', async () => {
    const client = await authenticate();
    const tag = (await (
      await req('/tags', { client, method: 'POST', body: { name: 'Работа', color: '#542ebb' } })
    ).json()) as Tag;
    const item = await create(client, { content: 'ПрИвЕт мир 😀\n\nSecond line', tags: [tag.id] });
    const note = await create(client, { title: 'Новая заметка', content: '# Заголовок' }, '/notes');
    const link = await create(client, { content: 'https://react.dev/learn' });
    expect(link.type).toBe('link');
    expect((await feed(client, '?q=привет&tag=' + tag.id)).items.map((item) => item.id)).toEqual([
      item.id,
    ]);
    expect((await feed(client, '?q=' + encodeURIComponent("a' b"))).items).toEqual([]);
    const first = await feed(client, '?sort=asc&limit=1');
    const next = await feed(client, '?sort=asc&limit=2&cursor=' + first.nextCursor);
    expect(new Set([...first.items, ...next.items].map((item) => item.id)).size).toBe(3);
    const edited = await req('/items/' + item.id, {
      method: 'PATCH',
      client,
      body: { version: 1, content: 'Изменено', favorite: true, pinned: true },
    });
    expect(await edited.json()).toMatchObject({ version: 2, pinned: true, favorite: true });
    const stale = await req('/items/' + item.id, {
      method: 'PATCH',
      client,
      body: { version: 1, content: 'Старая версия' },
    });
    expect(stale.status).toBe(409);
    expect((await stale.json()).error.detail.content).toBe('Изменено');
    expect((await feed(client, '?pinned=true&favorite=true')).items).toHaveLength(1);
    expect(
      (
        await req('/tags/' + tag.id, {
          client,
          method: 'PATCH',
          body: { name: 'Встреча', color: '#000000' },
        })
      ).status,
    ).toBe(200);
    expect((await feed(client, '?q=встреча')).items).toHaveLength(1);
    expect((await req('/tags/' + tag.id, { client, method: 'DELETE' })).status).toBe(204);
    expect((await feed(client, '?q=встреча')).items).toHaveLength(0);
    expect((await req('/notes/' + note.id, { client })).status).toBe(200);
    expect(
      (
        await req('/items/bulk', {
          client,
          method: 'POST',
          body: { ids: [note.id, randomUUID()], action: 'delete' },
        })
      ).status,
    ).toBe(200);
    expect((await req('/notes/' + note.id, { client })).status).toBe(404);
    await instance.app.close();
    await launch();
    expect((await feed(client, '?q=изменено')).items[0].id).toBe(item.id);
  });
  it('uses mutation keys, deduplicates bytes, detects image locally and serves authenticated ranges', async () => {
    const client = await authenticate();
    const key = randomUUID();
    for (const code of [201, 200])
      expect(
        (
          await req('/items', {
            client,
            method: 'POST',
            body: { content: 'idempotent' },
            headers: { 'Idempotency-Key': key },
          })
        ).status,
      ).toBe(code);
    const bytes = 'streamed payload';
    const [a, b] = await Promise.all([
      stage(client, bytes, 'first.html', 'text/html'),
      stage(client, bytes, 'second.txt', 'application/javascript'),
    ]);
    const one = await create(client, { uploads: [a.id] });
    const two = await create(client, { uploads: [b.id] });
    expect(one.attachments[0].sha256).toBe(hash(bytes));
    const download = await req('/files/' + a.id + '/stream', {
      client,
      headers: { Range: 'bytes=0-7' },
    });
    expect(download.status).toBe(206);
    expect(download.headers.get('content-type')).toContain('application/octet-stream');
    expect(download.headers.get('content-disposition')).toContain('attachment;');
    expect(download.headers.get('content-range')).toBe('bytes 0-7/16');
    expect(await download.text()).toBe('streamed');
    const invalid = await req('/files/' + a.id + '/stream', {
      client,
      headers: { Range: 'bytes=999-' },
    });
    expect(invalid.status).toBe(416);
    expect(invalid.headers.get('content-range')).toBe('bytes */16');
    const stats = await (await req('/storage/stats', { client })).json();
    expect(stats).toMatchObject({ blobs: 1, saved: 16 });
    expect((await req('/items/' + one.id, { client, method: 'DELETE' })).status).toBe(204);
    expect(await (await req('/files/' + b.id + '/download', { client })).text()).toBe(bytes);
    expect((await req('/items/' + two.id, { client, method: 'DELETE' })).status).toBe(204);
    expect((await (await req('/storage/stats', { client })).json()).blobs).toBe(0);
    const png = await sharp({ create: { width: 300, height: 120, channels: 3, background: '#345acd' } })
      .png()
      .toBuffer();
    const upload = await stage(client, new Uint8Array(png), 'odd.txt', 'text/plain');
    const image = await create(client, { uploads: [upload.id] });
    expect(image.type).toBe('image');
    expect(image.attachments[0]).toMatchObject({
      mime: 'image/png',
      thumbnail: true,
      width: 300,
      height: 120,
    });
    expect(
      (await req('/files/' + upload.id + '/thumbnail', { client })).headers.get('content-type'),
    ).toBe('image/webp');
    expect(((await (await req('/files/' + upload.id, { client })).json()) as Attachment).sha256).toBe(
      hash(png),
    );
  });
  it('rejects oversized uploads and removes cancelled staged attachments', async () => {
    const client = await authenticate();
    const form = new FormData();
    form.set('file', new Blob([new Uint8Array(1024 ** 2 + 1)]), 'too-big.bin');
    expect((await req('/files/upload', { client, method: 'POST', body: form })).status).toBe(413);
    const upload = await stage(client, 'cancel this');
    expect((await req('/files/uploads/' + upload.id, { client, method: 'DELETE' })).status).toBe(204);
    expect(
      (await req('/items', { client, method: 'POST', body: { uploads: [upload.id] } })).status,
    ).toBe(404);
    expect(instance.files.pending.size).toBe(0);
  });
  it('streams a ZIP via a session-bound one-use ticket', async () => {
    const client = await authenticate(),
      peer = await authenticate('/auth/login');
    const file = await stage(client, 'document');
    await create(client, { uploads: [file.id] });
    const { url } = await (
      await req('/downloads', { client, method: 'POST', body: { ids: [file.id] } })
    ).json();
    const path = url.slice('/api/v1'.length);
    expect((await req(path, { client: peer })).status).toBe(404);
    const stream = await req(path, { client });
    expect(stream.headers.get('content-type')).toContain('application/zip');
    expect(new Uint8Array(await stream.arrayBuffer()).slice(0, 2)).toEqual(new Uint8Array([80, 75]));
    expect((await req(path, { client })).status).toBe(404);
  });
});
describe('realtime, share and backup', () => {
  it('authenticates Socket.IO and sends committed changes across devices', async () => {
    const client = await authenticate(),
      peer = await authenticate('/auth/login');
    const unauth = io(origin, {
      transports: ['websocket'],
      extraHeaders: { Origin: origin },
      reconnection: false,
    });
    sockets.push(unauth);
    await new Promise<void>((resolve) => unauth.once('connect_error', () => resolve()));
    const socket = io(origin, {
      transports: ['websocket'],
      extraHeaders: { Origin: origin, Cookie: peer.cookie },
      reconnection: false,
    });
    sockets.push(socket);
    await new Promise<void>((resolve) => socket.once('connect', () => resolve()));
    const changed = new Promise((resolve) => {
      socket.on('change', (change) => {
        if (change.event === 'item:created') resolve(change);
      });
    });
    const item = await create(client, { content: 'sync' });
    expect(await changed).toMatchObject({ event: 'item:created', id: item.id, actor: client.deviceId });
    expect((await req('/items/' + item.id, { client: peer })).status).toBe(200);
    const disconnect = new Promise<void>((resolve) => socket.once('disconnect', () => resolve()));
    await req('/devices/' + peer.deviceId + '/revoke', { client, method: 'POST' });
    await disconnect;
    expect((await req('/auth/session', { client: peer })).status).toBe(401);
  });
  it('stages a system share for confirmation and requires the owner session', async () => {
    const client = await authenticate(),
      peer = await authenticate('/auth/login');
    const headers = {
      'Sec-Fetch-Site': 'none',
      'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Dest': 'document',
    };
    const form = new FormData();
    form.set('text', 'https://example.test');
    expect((await req('/share', { method: 'POST', headers, body: form })).headers.get('location')).toBe(
      '/?share=auth',
    );
    expect((await req('/share', { method: 'POST', client, body: form })).status).toBe(403);
    const serialized = new Request(origin, { method: 'POST', body: form });
    const shared = await instance.app.inject({
      url: '/api/v1/share',
      method: 'POST',
      headers: {
        ...headers,
        host: new URL(origin).host,
        cookie: client.cookie,
        'content-type': serialized.headers.get('content-type')!,
      },
      payload: Buffer.from(await serialized.arrayBuffer()),
    });
    expect(shared.statusCode).toBe(303);
    const path = '/share/' + new URL(String(shared.headers.location), origin).searchParams.get('share');
    expect((await req(path, { method: 'POST', client: peer })).status).toBe(404);
    expect(await (await req(path, { method: 'POST', client })).json()).toMatchObject({
      text: 'https://example.test',
    });
    expect((await feed(client)).items).toEqual([]);
  });
  it('exports, checks and restores a consistent ZIP while revoking sessions', async () => {
    const client = await authenticate();
    const attachment = await stage(client, 'backup content');
    await create(client, { content: 'Before', uploads: [attachment.id] });
    const exported = await req('/backup/export', { client, method: 'POST' });
    expect(exported.status).toBe(200);
    const raw = new Uint8Array(await exported.arrayBuffer());
    const verify = await req('/backup/validate', { client, method: 'POST', body: archiveForm(raw) });
    expect(verify.status).toBe(200);
    expect(await verify.json()).toMatchObject({ valid: true, files: 1 });
    expect(
      (
        await req('/backup/validate', {
          client,
          method: 'POST',
          body: archiveForm(new Uint8Array([1, 2, 3])),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await req('/backup/validate', {
          client,
          method: 'POST',
          body: archiveForm(await zipWith('unexpected.txt')),
        })
      ).status,
    ).toBe(400);
    const changed = Buffer.from(raw);
    const payloadAt = changed.indexOf('backup content');
    expect(payloadAt).toBeGreaterThan(0);
    changed[payloadAt] ^= 1;
    expect(
      (
        await req('/backup/validate', {
          client,
          method: 'POST',
          body: archiveForm(new Uint8Array(changed)),
        })
      ).status,
    ).toBe(400);
    expect(
      (await req('/backup/restore', { client, method: 'POST', body: archiveForm(raw) })).status,
    ).toBe(400);
    await create(client, { content: 'After' });
    const restored = await req('/backup/restore', {
      client,
      method: 'POST',
      body: archiveForm(raw, true),
    });
    expect(restored.status).toBe(200);
    expect((await req('/auth/session', { client })).status).toBe(401);
    const newClient = await authenticate('/auth/login', 'Recovered', '956731');
    expect((await feed(newClient)).items.map((item) => item.content)).toEqual(['Before']);
    expect(
      await (await req('/files/' + attachment.id + '/download', { client: newClient })).text(),
    ).toBe('backup content');
  });
});

it('recognizes the same browser only after correct PIN and does not restore revoked trust', async () => {
  const setup = await req('/setup/initialize', { method: 'POST', body: { pin, name: 'Browser' } });
  const remembered = setup.headers
    .getSetCookie()
    .find((value) => value.startsWith('ls_device='))!
    .split(';')[0];
  const session = setup.headers
    .getSetCookie()
    .find((value) => value.startsWith('ls_session='))!
    .split(';')[0];
  const identity = (await setup.json()) as Identity;
  const client = { ...identity, cookie: session };
  expect((await req('/auth/session', { headers: { Cookie: remembered } })).status).toBe(401);
  expect((await req('/auth/logout', { client, method: 'POST' })).status).toBe(204);
  const login = await req('/auth/login', {
    method: 'POST',
    headers: { Cookie: remembered },
    body: { pin, name: 'Browser' },
  });
  const same = (await login.json()) as Identity;
  expect(same.deviceId).toBe(identity.deviceId);
  const newClient = { ...same, cookie: login.headers.getSetCookie()[0].split(';')[0] };
  await req('/devices/' + same.deviceId + '/revoke', { client: newClient, method: 'POST' });
  const replacement = await req('/auth/login', {
    method: 'POST',
    headers: { Cookie: remembered },
    body: { pin, name: 'Browser' },
  });
  expect(((await replacement.json()) as Identity).deviceId).not.toBe(identity.deviceId);
});

it('cancels an active streaming upload and cleans partial data', async () => {
  const client = await authenticate(),
    id = randomUUID();
  const upload = nativeRequest(origin + '/api/v1/files/upload', {
    method: 'POST',
    headers: {
      Origin: origin,
      Cookie: client.cookie,
      'X-CSRF-Token': client.csrf,
      'X-Upload-ID': id,
      'Content-Type': 'multipart/form-data; boundary=localshare-test',
    },
  });
  upload.on('error', () => undefined);
  upload.write(
    '--localshare-test\r\nContent-Disposition: form-data; name="file"; filename="active.txt"\r\nContent-Type: text/plain\r\n\r\n',
  );
  upload.write(Buffer.alloc(64 * 1024, 65));
  try {
    await expect.poll(() => instance.files.active.has(id)).toBe(true);
    expect((await req('/files/uploads/' + id, { client, method: 'DELETE' })).status).toBe(204);
    upload.end('\r\n--localshare-test--\r\n');
    await expect.poll(() => instance.files.active.has(id)).toBe(false);
    expect(instance.files.pending.size).toBe(0);
    expect(instance.files.stats().temp).toBe(0);
  } finally {
    upload.destroy();
  }
});
it('sends detected WAV with inline range support and rejects low free space', async () => {
  const client = await authenticate();
  const wav = Buffer.alloc(64);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(56, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(8000, 28);
  wav.writeUInt16LE(1, 32);
  wav.writeUInt16LE(8, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(20, 40);
  const upload = await stage(client, new Uint8Array(wav), 'tone.bin', 'application/octet-stream');
  const item = await create(client, { uploads: [upload.id] });
  expect(item.type).toBe('audio');
  const audio = await req('/files/' + upload.id + '/stream', {
    client,
    headers: { Range: 'bytes=0-43' },
  });
  expect(audio.status).toBe(206);
  expect(audio.headers.get('content-type')).toMatch(/^audio\//);
  expect(audio.headers.get('content-disposition')).toContain('inline');
  expect((await audio.arrayBuffer()).byteLength).toBe(44);
  instance.files.config.minFree = Number.MAX_SAFE_INTEGER;
  const form = new FormData();
  form.set('file', new Blob(['small']), 'disk.txt');
  expect((await req('/files/upload', { method: 'POST', client, body: form })).status).toBe(507);
});
