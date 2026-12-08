import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { now, type Store } from './db.js';
import { lan, type Config } from './config.js';

const derive = promisify(scrypt);
export const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
export const token = () => randomBytes(32).toString('base64url');
export const safeEqual = (left: string, right: string) => {
  const a = Buffer.from(left),
    b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
};
export async function hashPin(pin: string) {
  const salt = randomBytes(16);
  return `scrypt:${salt.toString('hex')}:${((await derive(pin, salt, 64)) as Buffer).toString('hex')}`;
}
export async function checkPin(pin: string, stored: string) {
  const [, salt, digest] = stored.split(':');
  if (!salt || !digest) return false;
  return safeEqual(
    ((await derive(pin, Buffer.from(salt, 'hex'), 64)) as Buffer).toString('hex'),
    digest,
  );
}
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly detail?: unknown,
  ) {
    super(code);
  }
}
export function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new ApiError(400, 'VALIDATION_ERROR');
  return result.data;
}
export function sessionToken(cookie: string | undefined) {
  return cookie?.match(/(?:^|;\s*)ls_session=([\w-]{43})(?:;|$)/)?.[1];
}
export function deviceToken(cookie: string | undefined) {
  return cookie?.match(/(?:^|;\s*)ls_device=([\w-]{43})(?:;|$)/)?.[1];
}
export const deviceCookie = (config: Config, raw: string) =>
  `ls_device=${raw}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000${config.secure ? '; Secure' : ''}`;

export type Auth = {
  sessionId: string;
  deviceId: string;
  name: string;
  expiresAt: string;
  lastSeenAt: string;
  csrf: string;
};
export function authenticate(store: Store, raw: string | undefined): Auth | undefined {
  if (!raw) return;
  const result = store.get<Omit<Auth, 'csrf'>>(
    `SELECT s.id sessionId,d.id deviceId,d.name,s.expires_at expiresAt,s.last_seen_at lastSeenAt
    FROM sessions s JOIN devices d ON s.device_id=d.id WHERE s.token_hash=? AND s.revoked_at IS NULL
    AND d.revoked_at IS NULL AND s.expires_at>?`,
    hash(raw),
    now(),
  );
  if (!result) return;
  if (Date.now() - Date.parse(result.lastSeenAt) > 30_000) {
    const date = now();
    store.run('UPDATE sessions SET last_seen_at=? WHERE id=?', date, result.sessionId);
    store.run('UPDATE devices SET last_seen_at=? WHERE id=?', date, result.deviceId);
    result.lastSeenAt = date;
  }
  return { ...result, csrf: hash(`csrf:${raw}`) };
}
export function createSession(store: Store, config: Config, deviceId: string) {
  const raw = token(),
    date = now(),
    id = randomUUID();
  store.run(
    'INSERT INTO sessions VALUES (?,?,?,?,?,?,NULL)',
    id,
    deviceId,
    hash(raw),
    date,
    date,
    new Date(Date.now() + config.ttl).toISOString(),
  );
  return raw;
}
export const cookie = (config: Config, raw = '') =>
  `ls_session=${raw}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${raw ? Math.floor(config.ttl / 1000) : 0}${config.secure ? '; Secure' : ''}`;
export function trustedOrigin(config: Config, host: string | undefined, port: number) {
  if (!host) return undefined;
  if (config.publicUrl?.host === host) return config.publicUrl.origin;
  const ips = ['localhost', '127.0.0.1', '[::1]', ...lan()];
  const concreteHost = config.HOST.includes(':') ? `[${config.HOST}]` : config.HOST;
  if (!['0.0.0.0', '::'].includes(config.HOST)) ips.push(concreteHost);
  const scheme = config.tls ? 'https' : 'http';
  return ips.some((ip) => host === `${ip}:${port}` || (host === ip && port === (config.tls ? 443 : 80)))
    ? `${scheme}://${host}`
    : undefined;
}
export function checkMutation(
  request: FastifyRequest,
  origin: string | undefined,
  auth: Auth | undefined,
  share = false,
) {
  if (!origin) throw new ApiError(403, 'UNTRUSTED_HOST');
  if (share) return;
  if (request.headers.origin !== origin) throw new ApiError(403, 'UNTRUSTED_ORIGIN');
  if (
    auth &&
    (typeof request.headers['x-csrf-token'] !== 'string' ||
      !safeEqual(request.headers['x-csrf-token'], auth.csrf))
  ) {
    throw new ApiError(403, 'CSRF');
  }
}
export class PinLimiter {
  private attempts = new Map<string, { count: number; until: number }>();
  private running = 0;
  async verify(ip: string, pin: string, stored: string) {
    const date = Date.now();
    for (const [key, value] of this.attempts) if (value.until <= date) this.attempts.delete(key);
    const current = this.attempts.get(ip);
    if ((current?.count ?? 0) >= 5 || this.running >= 4 || this.attempts.size >= 4096)
      throw new ApiError(429, 'RATE_LIMIT');
    this.attempts.set(ip, { count: (current?.count ?? 0) + 1, until: date + 60_000 });
    this.running++;
    try {
      if (!(await checkPin(pin, stored))) {
        await new Promise((resolve) => setTimeout(resolve, 300));
        throw new ApiError(401, 'INVALID_PIN');
      }
      this.attempts.delete(ip);
    } finally {
      this.running--;
    }
  }
}
