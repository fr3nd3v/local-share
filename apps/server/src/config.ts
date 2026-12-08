import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';

const boolean = z
  .enum(['true', 'false'])
  .default('false')
  .transform((v) => v === 'true');
const schema = z.object({
  HOST: z.string().default('127.0.0.1'),
  PORT: z.coerce.number().int().min(0).max(65535).default(8443),
  PUBLIC_URL: z.string().default(''),
  DATA_DIR: z.string().min(1).default('./data'),
  TLS_ENABLED: boolean,
  TLS_CERT_PATH: z.string().default(''),
  TLS_KEY_PATH: z.string().default(''),
  ALLOW_INSECURE_LAN: boolean,
  MAX_UPLOAD_SIZE_MB: z.coerce.number().min(0.001).max(102400).default(10240),
  MAX_PARALLEL_UPLOADS: z.coerce.number().int().min(1).max(16).default(3),
  MIN_FREE_SPACE_MB: z.coerce.number().min(0).default(512),
  SESSION_TTL_DAYS: z.coerce.number().min(0.001).max(365).default(30),
  LOG_LEVEL: z.enum(['silent', 'trace', 'debug', 'info', 'warn', 'error', 'fatal']).default('info'),
});
export const loopback = (ip: string) => ip === '::1' || /^127\./.test(ip) || /^::ffff:127\./.test(ip);
function localHost(host: string) {
  const address = host.replace(/^\[|\]$/g, '');
  return address === 'localhost' || (isIP(address) !== 0 && loopback(address));
}
export const lan = () => [
  ...new Set(
    Object.values(networkInterfaces())
      .flatMap((v) => v ?? [])
      .filter((v) => !v.internal && v.family === 'IPv4' && !v.address.startsWith('169.254.'))
      .map((v) => v.address),
  ),
];
export function loadConfig(env: NodeJS.ProcessEnv = process.env, { lanStartup = false } = {}) {
  const https = env.TLS_ENABLED === 'true' || /^https:\/\//i.test(env.PUBLIC_URL?.trim() ?? '');
  const allowInsecureLan = env.ALLOW_INSECURE_LAN ?? (lanStartup && !https ? 'true' : undefined);
  const bindLan = lanStartup && (env.TLS_ENABLED === 'true' || allowInsecureLan === 'true');
  const values = schema.parse({
    ...env,
    HOST: env.HOST ?? (bindLan ? '0.0.0.0' : undefined),
    ALLOW_INSECURE_LAN: allowInsecureLan,
  });
  if (!isIP(values.HOST) && values.HOST !== 'localhost')
    throw new Error('HOST must be an IP address or localhost');
  if (
    values.HOST !== 'localhost' &&
    !loopback(values.HOST) &&
    !values.TLS_ENABLED &&
    !values.ALLOW_INSECURE_LAN
  ) {
    throw new Error('LAN requires TLS or explicit ALLOW_INSECURE_LAN=true');
  }
  const publicUrl = values.PUBLIC_URL ? new URL(values.PUBLIC_URL) : undefined;
  if (
    publicUrl &&
    (!['https:', 'http:'].includes(publicUrl.protocol) ||
      publicUrl.pathname !== '/' ||
      publicUrl.username ||
      publicUrl.password ||
      publicUrl.search ||
      publicUrl.hash)
  )
    throw new Error('PUBLIC_URL must be an HTTP(S) origin');
  if (
    publicUrl &&
    publicUrl.protocol !== 'https:' &&
    !loopback(publicUrl.hostname) &&
    publicUrl.hostname !== 'localhost' &&
    !values.ALLOW_INSECURE_LAN
  ) {
    throw new Error('Insecure PUBLIC_URL requires ALLOW_INSECURE_LAN=true');
  }
  return {
    ...values,
    root: resolve(values.DATA_DIR),
    publicUrl,
    secure: values.TLS_ENABLED || publicUrl?.protocol === 'https:',
    maxBytes: Math.floor(values.MAX_UPLOAD_SIZE_MB * 1024 ** 2),
    minFree: Math.floor(values.MIN_FREE_SPACE_MB * 1024 ** 2),
    ttl: values.SESSION_TTL_DAYS * 86_400_000,
    tls: values.TLS_ENABLED
      ? { cert: readFileSync(values.TLS_CERT_PATH), key: readFileSync(values.TLS_KEY_PATH) }
      : undefined,
  };
}
export type Config = ReturnType<typeof loadConfig>;

export function networkInfo(config: Config, port: number, ips = lan()) {
  const host = config.HOST;
  const lanBound = !localHost(host);
  const wildcard = host === '0.0.0.0' || host === '::';
  const localAddress = wildcard ? (host === '::' ? '::1' : '127.0.0.1') : host;
  const direct = (address: string) => {
    const authority = address.includes(':') ? `[${address}]` : address;
    return `${config.tls ? 'https' : 'http'}://${authority}:${port}`;
  };
  const localUrls = new Set<string>();
  const deviceUrls = new Set<string>();
  if (config.publicUrl) {
    const urls = localHost(config.publicUrl.hostname) ? localUrls : deviceUrls;
    urls.add(config.publicUrl.origin);
  }
  // When HTTPS terminates at a proxy, direct HTTP cannot use the Secure session cookie.
  if (!config.secure || config.tls) {
    if (wildcard || !lanBound) localUrls.add(direct(localAddress));
    if (lanBound) {
      for (const address of wildcard ? ips : [host]) deviceUrls.add(direct(address));
    }
  }
  return {
    ips,
    urls: [...deviceUrls, ...localUrls],
    localUrls: [...localUrls],
    deviceUrls: [...deviceUrls],
    secure: config.secure,
    port,
    lanBound,
  };
}

export function loadEnv() {
  if (existsSync('.env')) process.loadEnvFile('.env');
}
