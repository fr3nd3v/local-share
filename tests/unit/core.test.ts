import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { loadConfig, loopback, networkInfo } from '../../apps/server/src/config.js';
import { backupPath } from '../../apps/server/src/backup.js';
import {
  attachmentKind,
  digestFile,
  disposition,
  isInline,
  parseRange,
  sanitizeName,
} from '../../apps/server/src/files.js';
import {
  hashPin,
  checkPin,
  token,
  hash,
  sessionToken,
  trustedOrigin,
} from '../../apps/server/src/security.js';
import {
  feedQuery,
  itemCreate,
  itemPatch,
  loginSchema,
  textLimit,
  validLink,
} from '../../packages/shared/src/contracts.js';

describe('shared validation', () => {
  it('accepts 6–12 digits, meaningful Unicode and supported filters', () => {
    expect(loginSchema.parse({ name: '  Планшет 🌍  ', pin: '004242' }).name).toBe('Планшет 🌍');
    expect(loginSchema.safeParse({ name: 'Device', pin: 'abcdef' }).success).toBe(false);
    expect(itemCreate.safeParse({ content: '😀\nПривет' }).success).toBe(true);
    expect(itemCreate.safeParse({ content: 'x'.repeat(textLimit + 1) }).success).toBe(false);
    expect(itemCreate.safeParse({ content: '  ' }).success).toBe(false);
    expect(itemPatch.safeParse({ version: 0 }).success).toBe(false);
    expect(feedQuery.parse({ limit: '5', pinned: 'false', sort: 'asc' })).toMatchObject({
      limit: 5,
      pinned: 'false',
      sort: 'asc',
    });
    expect(feedQuery.safeParse({ limit: '101' }).success).toBe(false);
  });
  it('allows only credential-free HTTP links', () => {
    for (const url of ['https://example.test/a', 'http://192.168.10.2:8080/'])
      expect(validLink(url)).toBe(true);
    for (const url of [
      'mailto:local@example.test',
      'javascript:',
      'https://user@example.test',
      '/relative',
    ])
      expect(validLink(url)).toBe(false);
  });
});
describe('credentials and origins', () => {
  it('uses randomized scrypt and opaque session tokens', async () => {
    const [one, two] = await Promise.all([hashPin('123456'), hashPin('123456')]);
    expect(one).toMatch(/^scrypt:[a-f0-9]{32}:[a-f0-9]{128}$/);
    expect(one).not.toBe(two);
    expect(await checkPin('123456', one)).toBe(true);
    expect(await checkPin('654321', one)).toBe(false);
    const raw = token();
    expect(raw).toHaveLength(43);
    expect(hash(raw)).toHaveLength(64);
    expect(sessionToken('x=a; ls_session=' + raw)).toBe(raw);
    expect(sessionToken('ls_session=short')).toBeUndefined();
  });
  it('requires explicit insecure LAN and allows only configured authorities', () => {
    expect(() => loadConfig({ HOST: '0.0.0.0' })).toThrow('LAN requires TLS');
    expect(() => loadConfig({ PORT: '99999' })).toThrow();
    const config = loadConfig({ PORT: '8443', PUBLIC_URL: 'https://share.example.test' });
    expect(trustedOrigin(config, 'share.example.test', 8443)).toBe('https://share.example.test');
    expect(trustedOrigin(config, '127.0.0.1:8443', 8443)).toBe('http://127.0.0.1:8443');
    expect(trustedOrigin(config, '192.0.2.255:8443', 8443)).toBeUndefined();
    expect(trustedOrigin(config, 'other.example.test', 8443)).toBeUndefined();
    expect(loopback('::ffff:127.0.0.1')).toBe(true);
  });
});
describe('launcher addresses', () => {
  const interfaces = ['192.168.1.25', '10.0.0.3'];

  it('advertises the local and LAN addresses on the assigned port for START.bat', () => {
    const config = loadConfig({}, { lanStartup: true });
    expect(config).toMatchObject({ HOST: '0.0.0.0', ALLOW_INSECURE_LAN: true });
    expect(networkInfo(config, 12345, interfaces)).toMatchObject({
      localUrls: ['http://127.0.0.1:12345'],
      deviceUrls: ['http://192.168.1.25:12345', 'http://10.0.0.3:12345'],
      lanBound: true,
    });
    expect(networkInfo(loadConfig({}), 12345, interfaces).deviceUrls).toEqual([]);
  });

  it('honors loopback, explicit HTTP disablement and an interface-specific bind', () => {
    expect(loadConfig({ HOST: '127.0.0.1' }, { lanStartup: true }).HOST).toBe('127.0.0.1');
    expect(loadConfig({ ALLOW_INSECURE_LAN: 'false' }, { lanStartup: true })).toMatchObject({
      HOST: '127.0.0.1',
      ALLOW_INSECURE_LAN: false,
    });
    const bound = loadConfig({ HOST: '192.168.1.25' }, { lanStartup: true });
    expect(networkInfo(bound, 8443, interfaces).deviceUrls).toEqual(['http://192.168.1.25:8443']);
  });

  it('advertises the configured HTTPS proxy origin without unusable direct HTTP URLs', () => {
    const config = loadConfig({ PUBLIC_URL: 'https://share.example.test' }, { lanStartup: true });
    expect(config).toMatchObject({ HOST: '127.0.0.1', ALLOW_INSECURE_LAN: false, secure: true });
    expect(networkInfo(config, 8443, interfaces)).toMatchObject({
      localUrls: [],
      deviceUrls: ['https://share.example.test'],
    });
  });
});
describe('storage boundaries', () => {
  it('normalizes names and limits inline types and ranges', () => {
    expect(sanitizeName('folder\\another/../Файл.pdf')).toBe('Файл.pdf');
    expect(sanitizeName('....')).toBe('download');
    expect(disposition('a\r\nb.txt')).not.toMatch(/[\r\n]/);
    expect(isInline('image/svg+xml')).toBe(false);
    expect(isInline('text/html')).toBe(false);
    expect(attachmentKind('image/png')).toBe('image');
    expect(attachmentKind('video/webm')).toBe('video');
    expect(attachmentKind('audio/wav')).toBe('audio');
    expect(parseRange('bytes=2-4', 8)).toEqual({ start: 2, end: 4 });
    expect(parseRange('bytes=5-', 8)).toEqual({ start: 5, end: 7 });
    expect(parseRange('bytes=-3', 8)).toEqual({ start: 5, end: 7 });
    expect(parseRange('bytes=8-', 8)).toBeUndefined();
    expect(parseRange('bytes=1-2,4-5', 8)).toBeUndefined();
    expect(parseRange('bytes=0-', 0)).toBeUndefined();
  });
  it('uses known archive entry names and streaming SHA-256', async () => {
    expect(backupPath('manifest.json')).toBe(true);
    expect(backupPath('files/' + '1'.repeat(64))).toBe(true);
    for (const path of [
      '../settings',
      '/localshare.sqlite',
      'files/a.zip',
      'files\\data',
      'thumbnails/xx.webp',
    ])
      expect(backupPath(path)).toBe(false);
    const dir = await mkdtemp(join(tmpdir(), 'ls-unit-'));
    try {
      const file = join(dir, 'a');
      await writeFile(file, 'abc');
      expect(await digestFile(file)).toBe(
        'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
