import Fastify, { LogController, type FastifyReply, type FastifyRequest } from 'fastify';
import { createServer, type Server as HttpServer } from 'node:http';
import { createServer as createTLS } from 'node:https';
import helmet from '@fastify/helmet';
import multipart from '@fastify/multipart';
import assets from '@fastify/static';
import { Server } from 'socket.io';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';
import {
  bulkInput,
  loginSchema,
  nameSchema,
  pinSchema,
  settingsInput,
  setupSchema,
  uuid,
  type Change,
  type Device,
  type Item,
  type Session,
  type Transfer,
} from '../../../packages/shared/src/contracts.js';
import { lan, loopback, type Config } from './config.js';
import { now, Store } from './db.js';
import {
  ApiError,
  authenticate,
  checkMutation,
  cookie,
  createSession,
  deviceCookie,
  deviceToken,
  hash,
  hashPin,
  parse,
  PinLimiter,
  safeEqual,
  sessionToken,
  token,
  trustedOrigin,
  type Auth,
} from './security.js';
import { Files, disposition } from './files.js';
import { Items } from './items.js';
import { Backups } from './backup.js';

const prefix = '/api/v1';
const publicRoutes = new Set(
  ['/health', '/setup/status', '/setup/initialize', '/auth/login'].map((path) => prefix + path),
);
type SocketData = { auth: Auth; raw: string };
type Events = { change: (event: Change) => void; revoked: () => void };
const idOf = (request: FastifyRequest) => parse(z.object({ id: uuid }), request.params).id;

declare module 'fastify' {
  interface FastifyRequest {
    localAuth: Auth | null;
  }
}
export function createApp(config: Config, options: { bootstrap?: string; frontend?: string } = {}) {
  const app = Fastify<HttpServer>({
    ...httpOptions(config),
    serverFactory: (handler) =>
      config.tls ? (createTLS(config.tls, handler) as unknown as HttpServer) : createServer(handler),
  });
  const store = new Store(config.root);
  const files = new Files(store, config);
  const items = new Items(store, files);
  const backups = new Backups(store, files);
  const limiter = new PinLimiter();
  let bootstrap = options.bootstrap ?? token();
  let setupBusy = false,
    maintenance = false,
    archives = 0;
  const activeDownloads = new Map<string, Set<FastifyReply>>();
  const tickets = new Map<string, { owner: string; created: number; ids?: string[] }>();
  const incomingShares = new Map<
    string,
    { owner: string; created: number; text: string; uploads: Transfer[] }
  >();
  const port = () => (app.server.address() as AddressInfo | null)?.port ?? config.PORT;
  const emit = (event: string, id: string, actor: string, item?: Item) => {
    realtime.emit('change', {
      event,
      id,
      actor,
      type: item?.type,
      sender: item?.sender,
      title: (item?.title || item?.content)?.slice(0, 100),
    });
  };
  const hostOrigin = (host: string | undefined) => trustedOrigin(config, host, port());
  const realtime = new Server<Record<string, never>, Events, Record<string, never>, SocketData>(
    app.server,
    {
      serveClient: false,
      maxHttpBufferSize: 16_384,
      allowRequest: (req, cb) => {
        const expected = hostOrigin(req.headers.host);
        const raw = sessionToken(req.headers.cookie);
        cb(
          null,
          Boolean(
            !maintenance && expected && req.headers.origin === expected && authenticate(store, raw),
          ),
        );
      },
    },
  );
  const revoked = (sessionId: string) => {
    realtime.to('session:' + sessionId).emit('revoked');
    realtime.in('session:' + sessionId).disconnectSockets(true);
    for (const response of activeDownloads.get(sessionId) ?? []) response.raw.destroy();
    for (const [id, active] of files.active)
      if (active.sessionId === sessionId) files.cancel(id, sessionId);
    for (const [id, pending] of files.pending)
      if (pending.sessionId === sessionId) files.cancel(id, sessionId);
  };
  realtime.use((socket, next) => {
    const raw = sessionToken(socket.request.headers.cookie);
    const auth = authenticate(store, raw);
    if (
      !raw ||
      !auth ||
      maintenance ||
      socket.request.headers.origin !== hostOrigin(socket.request.headers.host)
    )
      return next(new Error('UNAUTHORIZED'));
    socket.data = { auth, raw };
    next();
  });
  realtime.on('connection', (socket) => {
    const auth = socket.data.auth;
    void socket.join(['session:' + auth.sessionId, 'device:' + auth.deviceId]);
    emit('device:connected', auth.deviceId, auth.deviceId);
    socket.on('disconnect', () => emit('device:disconnected', auth.deviceId, auth.deviceId));
  });
  const tick = setInterval(() => {
    if (maintenance) return;
    for (const socket of realtime.sockets.sockets.values()) {
      if (!authenticate(store, socket.data.raw)) revoked(socket.data.auth.sessionId);
    }
    for (const [id, share] of incomingShares)
      if (share.created + 3_600_000 < Date.now()) incomingShares.delete(id);
    for (const [id, ticket] of tickets) if (ticket.created + 60_000 < Date.now()) tickets.delete(id);
    files.expire();
    store.run('DELETE FROM mutation_keys WHERE expires_at<?', now());
  }, 15_000).unref();
  app.decorateRequest('localAuth', null);
  void app.register(helmet, {
    hsts: config.secure ? undefined : false,
    contentSecurityPolicy: {
      useDefaults: true,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'blob:'],
        mediaSrc: ["'self'", 'blob:'],
        connectSrc: ["'self'"],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
        upgradeInsecureRequests: null,
      },
    },
  });
  void app.register(multipart, {
    limits: { files: 20, parts: 30, fields: 10, fieldSize: 200_000, fileSize: config.maxBytes },
    throwFileSizeLimit: false,
  });

  app.addHook('onRequest', (request, reply, done) => {
    reply.header('X-Request-ID', request.id).header('Referrer-Policy', 'no-referrer');
    const origin = hostOrigin(request.headers.host);
    if (!origin) return done(new ApiError(403, 'UNTRUSTED_HOST'));
    const path = request.url.split('?')[0];
    if (!path.startsWith(prefix + '/')) return done();
    reply.header('Cache-Control', 'no-store');
    const shared = path === prefix + '/share';
    const safe = ['GET', 'HEAD'].includes(request.method);
    const current = authenticate(store, sessionToken(request.headers.cookie));
    request.localAuth = current ?? null;
    try {
      if (shared && !current) {
        reply.redirect('/?share=auth', 303);
        return;
      }
      if (!publicRoutes.has(path) && !current) throw new ApiError(401, 'UNAUTHORIZED');
      if (!safe) {
        checkMutation(request, origin, publicRoutes.has(path) ? undefined : current, shared);
        if (maintenance) throw new ApiError(503, 'MAINTENANCE');
      }
      done();
    } catch (error) {
      done(error as Error);
    }
  });
  app.setErrorHandler((error: Error & { code?: string; statusCode?: number }, request, reply) => {
    if (error instanceof ApiError) {
      if (error.status === 429) reply.header('Retry-After', '60');
      if (error.code !== 'INVALID_RANGE') reply.removeHeader('Content-Length');
      return reply
        .code(error.status)
        .send({
          error: { code: error.code, message: error.code, requestId: request.id, detail: error.detail },
        });
    }
    if (error.statusCode && error.statusCode < 500)
      return reply
        .code(error.statusCode)
        .send({
          error: {
            code: error.statusCode === 413 ? 'FILE_TOO_LARGE' : 'VALIDATION_ERROR',
            message: 'Invalid request',
            requestId: request.id,
          },
        });
    request.log.error({ code: error.code, kind: error.name }, 'Request failed');
    return reply
      .code(500)
      .send({ error: { code: 'INTERNAL_ERROR', message: 'Internal error', requestId: request.id } });
  });
  const auth = (req: FastifyRequest) => req.localAuth!;
  const liveMutation = (req: FastifyRequest) => {
    if (maintenance) throw new ApiError(503, 'MAINTENANCE');
    const current = authenticate(store, sessionToken(req.headers.cookie));
    if (!current) throw new ApiError(401, 'UNAUTHORIZED');
    return current;
  };
  const credential = () =>
    store.get<{ pin_hash: string }>('SELECT pin_hash FROM credentials WHERE id=1')?.pin_hash;
  const isLocal = (req: FastifyRequest) =>
    loopback(req.ip) && /^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(req.headers.host ?? '');
  const login = (
    value: ReturnType<typeof loginSchema.parse>,
    req: FastifyRequest,
    reply: FastifyReply,
  ) => {
    const remembered = deviceToken(req.headers.cookie);
    const known = remembered
      ? store.get<{ device_id: string }>(
          `SELECT k.device_id FROM device_keys k JOIN devices d ON d.id=k.device_id
      WHERE k.token_hash=? AND d.revoked_at IS NULL`,
          hash(remembered),
        )
      : undefined;
    const device =
      authenticate(store, sessionToken(req.headers.cookie))?.deviceId ??
      known?.device_id ??
      randomUUID();
    const date = now();
    store.run(
      `INSERT INTO devices VALUES(?,?,?,?,?,NULL) ON CONFLICT(id) DO UPDATE SET
      name=excluded.name,device_type=excluded.device_type,last_seen_at=excluded.last_seen_at`,
      device,
      value.name,
      value.deviceType,
      date,
      date,
    );
    const recognition = known?.device_id === device && remembered ? remembered : token();
    store.run(
      'INSERT INTO device_keys VALUES(?,?) ON CONFLICT(device_id) DO UPDATE SET token_hash=excluded.token_hash',
      hash(recognition),
      device,
    );
    const raw = createSession(store, config, device);
    reply.header('Set-Cookie', [cookie(config, raw), deviceCookie(config, recognition)]);
    return authenticate(store, raw);
  };
  app.get(prefix + '/health', () => ({ status: 'ok' }));
  app.get(prefix + '/setup/status', (req) => ({
    initialized: Boolean(credential()),
    local: isLocal(req),
  }));
  app.post(prefix + '/setup/initialize', async (req, reply) => {
    const value = parse(setupSchema, req.body);
    if (credential() || setupBusy) throw new ApiError(409, 'SETUP_COMPLETE');
    if (!isLocal(req) && (!value.bootstrap || !bootstrap || !safeEqual(value.bootstrap, bootstrap)))
      throw new ApiError(403, 'BOOTSTRAP_REQUIRED');
    setupBusy = true;
    try {
      const digest = await hashPin(value.pin);
      const identity = store.transaction(() => {
        store.run('INSERT INTO credentials VALUES(1,?,?,?)', digest, now(), now());
        return login(value, req, reply);
      });
      bootstrap = '';
      return reply.code(201).send(identity);
    } finally {
      setupBusy = false;
    }
  });
  app.post(prefix + '/auth/login', async (req, reply) => {
    const value = parse(loginSchema, req.body),
      stored = credential();
    if (!stored) throw new ApiError(409, 'SETUP_REQUIRED');
    await limiter.verify(req.ip, value.pin, stored);
    if (maintenance) throw new ApiError(503, 'MAINTENANCE');
    if (stored !== credential()) throw new ApiError(401, 'INVALID_PIN');
    const identity = store.transaction(() => login(value, req, reply));
    emit('device:updated', identity!.deviceId, identity!.deviceId);
    return identity;
  });
  app.get(prefix + '/auth/session', (req) => auth(req));
  app.post(prefix + '/auth/logout', (req, reply) => {
    const current = auth(req);
    store.run('UPDATE sessions SET revoked_at=? WHERE id=?', now(), current.sessionId);
    revoked(current.sessionId);
    return reply.header('Set-Cookie', cookie(config)).code(204).send();
  });
  app.get(prefix + '/auth/sessions', (req) =>
    store
      .all<Session>(
        `SELECT s.id,s.device_id deviceId,d.name,s.expires_at expiresAt,s.last_seen_at lastSeenAt
    FROM sessions s JOIN devices d ON s.device_id=d.id WHERE s.revoked_at IS NULL AND s.expires_at>? ORDER BY s.last_seen_at DESC`,
        now(),
      )
      .map((row) => ({ ...row, current: row.id === auth(req).sessionId })),
  );
  app.delete(prefix + '/auth/sessions/:id', (req, reply) => {
    const id = idOf(req);
    const session = store.get<{ device_id: string }>(
      'SELECT device_id FROM sessions WHERE id=? AND revoked_at IS NULL',
      id,
    );
    if (!session) throw new ApiError(404, 'NOT_FOUND');
    store.run('UPDATE sessions SET revoked_at=? WHERE id=?', now(), id);
    revoked(id);
    emit('device:updated', session.device_id, auth(req).deviceId);
    if (id === auth(req).sessionId) reply.header('Set-Cookie', cookie(config));
    return reply.code(204).send();
  });
  app.post(prefix + '/auth/revoke-all', (req, reply) => {
    const sessions = store.all<{ id: string }>('SELECT id FROM sessions WHERE revoked_at IS NULL');
    store.run('UPDATE sessions SET revoked_at=? WHERE revoked_at IS NULL', now());
    sessions.forEach(({ id }) => revoked(id));
    emit('device:updated', auth(req).deviceId, auth(req).deviceId);
    return reply.header('Set-Cookie', cookie(config)).code(204).send();
  });
  app.post(prefix + '/auth/change-pin', async (req, reply) => {
    const input = parse(z.object({ pin: pinSchema, newPin: pinSchema }), req.body);
    const old = credential()!;
    await limiter.verify(req.ip, input.pin, old);
    const hashed = await hashPin(input.newPin);
    const current = liveMutation(req);
    if (credential() !== old) throw new ApiError(409, 'VERSION_CONFLICT');
    const others = store.all<{ id: string }>(
      'SELECT id FROM sessions WHERE id<>? AND revoked_at IS NULL',
      current.sessionId,
    );
    store.transaction(() => {
      store.run('UPDATE credentials SET pin_hash=?,updated_at=? WHERE id=1', hashed, now());
      store.run(
        'UPDATE sessions SET revoked_at=? WHERE id<>? AND revoked_at IS NULL',
        now(),
        current.sessionId,
      );
    });
    others.forEach(({ id }) => revoked(id));
    return reply.code(204).send();
  });
  const deviceList = () =>
    store
      .all<Omit<Device, 'online'>>(
        `SELECT d.id,d.name,d.device_type type,d.created_at createdAt,d.last_seen_at lastSeenAt,d.revoked_at revokedAt,
    (SELECT count(*) FROM sessions s WHERE s.device_id=d.id AND s.revoked_at IS NULL AND s.expires_at>?) sessions FROM devices d ORDER BY d.last_seen_at DESC`,
        now(),
      )
      .map((device) => ({
        ...device,
        online: Boolean(realtime.sockets.adapter.rooms.get('device:' + device.id)?.size),
      }));
  app.get(prefix + '/devices', deviceList);
  app.get(prefix + '/devices/current', (req) =>
    deviceList().find((device) => device.id === auth(req).deviceId),
  );
  app.patch(prefix + '/devices/:id', (req) => {
    const id = idOf(req),
      input = parse(z.object({ name: nameSchema }), req.body);
    if (!store.run('UPDATE devices SET name=? WHERE id=?', input.name, id).changes)
      throw new ApiError(404, 'NOT_FOUND');
    emit('device:updated', id, auth(req).deviceId);
    return deviceList().find((device) => device.id === id);
  });
  app.post(prefix + '/devices/:id/revoke', (req, reply) => {
    const id = idOf(req),
      date = now();
    const sessions = store.all<{ id: string }>(
      'SELECT id FROM sessions WHERE device_id=? AND revoked_at IS NULL',
      id,
    );
    store.transaction(() => {
      if (!store.run('UPDATE devices SET revoked_at=? WHERE id=?', date, id).changes)
        throw new ApiError(404, 'NOT_FOUND');
      store.run('UPDATE sessions SET revoked_at=? WHERE device_id=? AND revoked_at IS NULL', date, id);
    });
    sessions.forEach((session) => revoked(session.id));
    emit('device:revoked', id, auth(req).deviceId);
    if (id === auth(req).deviceId) reply.header('Set-Cookie', cookie(config));
    return reply.code(204).send();
  });
  app.delete(prefix + '/devices/:id', (req, reply) => {
    const id = idOf(req);
    if (!store.run('DELETE FROM devices WHERE id=? AND revoked_at IS NOT NULL', id).changes)
      throw new ApiError(409, 'REVOKE_FIRST');
    emit('device:updated', id, auth(req).deviceId);
    return reply.code(204).send();
  });
  const publishPatch = (result: ReturnType<Items['patch']>, actor: string) => {
    const { item, previous } = result;
    emit(item.type === 'note' ? 'note:updated' : 'item:updated', item.id, actor, item);
    if (item.pinned !== previous.pinned)
      emit(item.pinned ? 'item:pinned' : 'item:unpinned', item.id, actor, item);
    if (item.favorite !== previous.favorite)
      emit(item.favorite ? 'item:favorited' : 'item:unfavorited', item.id, actor, item);
    return item;
  };
  for (const route of ['items', 'notes']) {
    const path = prefix + '/' + route,
      note = route === 'notes';
    app.get(path, (req) => items.list(req.query, note));
    app.post(path, (req, reply) => {
      const key = req.headers['idempotency-key']
        ? parse(z.string().regex(/^[\w-]{8,100}$/), req.headers['idempotency-key'])
        : undefined;
      const { item, created } = items.create(req.body, auth(req), key, note);
      if (created)
        emit(item.type === 'note' ? 'note:created' : 'item:created', item.id, auth(req).deviceId, item);
      return reply.code(created ? 201 : 200).send(item);
    });
    app.get(path + '/:id', (req) => items.get(idOf(req), note));
    app.patch(path + '/:id', (req) =>
      publishPatch(items.patch(idOf(req), req.body, note), auth(req).deviceId),
    );
    app.delete(path + '/:id', (req, reply) => {
      if (archives) throw new ApiError(503, 'MAINTENANCE');
      const item = items.remove(idOf(req), note);
      emit(item.type === 'note' ? 'note:deleted' : 'item:deleted', item.id, auth(req).deviceId, item);
      return reply.code(204).send();
    });
  }
  app.post(prefix + '/items/bulk', (req) => {
    const input = parse(bulkInput, req.body),
      actor = auth(req).deviceId;
    if (input.action === 'tag' && !input.tag) throw new ApiError(400, 'UNKNOWN_TAG');
    if (input.action === 'delete' && archives) throw new ApiError(503, 'MAINTENANCE');
    return [...new Set(input.ids)].map((id) => {
      try {
        const item = items.get(id);
        if (input.action === 'delete') {
          items.remove(id, false);
          emit(item.type === 'note' ? 'note:deleted' : 'item:deleted', id, actor, item);
        } else {
          const patch = {
            version: item.version,
            ...(input.action === 'tag'
              ? {
                  tags: [
                    ...item.tags.map((tag) => tag.id).filter((tag) => tag !== input.tag),
                    input.tag,
                  ],
                }
              : input.action.endsWith('pin')
                ? { pinned: input.action === 'pin' }
                : { favorite: input.action === 'favorite' }),
          };
          publishPatch(items.patch(id, patch, false), actor);
        }
        return { id, ok: true };
      } catch (error) {
        return { id, ok: false, code: error instanceof ApiError ? error.code : 'INTERNAL_ERROR' };
      }
    });
  });
  app.get(prefix + '/search', (req) => items.list(req.query));
  app.get(prefix + '/tags', () => items.tags());
  app.post(prefix + '/tags', (req, reply) => {
    const tag = items.tag(req.body);
    emit('tag:created', tag.id, auth(req).deviceId);
    return reply.code(201).send(tag);
  });
  app.patch(prefix + '/tags/:id', (req) => {
    const tag = items.tag(req.body, idOf(req));
    emit('tag:updated', tag.id, auth(req).deviceId);
    return tag;
  });
  app.delete(prefix + '/tags/:id', (req, reply) => {
    const id = idOf(req);
    items.removeTag(id);
    emit('tag:deleted', id, auth(req).deviceId);
    return reply.code(204).send();
  });

  app.post(prefix + '/files/upload', async (req, reply) => {
    const id = parse(uuid, req.headers['x-upload-id'] ?? randomUUID());
    const session = auth(req).sessionId;
    const controller = files.start(id, session);
    const abort = () => controller.abort();
    req.raw.once('aborted', abort);
    try {
      let result: Transfer | undefined;
      for await (const part of req.parts({
        limits: { files: 1, fields: 0, parts: 2, fileSize: config.maxBytes + 1 },
      })) {
        if (part.type !== 'file' || part.fieldname !== 'file' || result)
          throw new ApiError(400, 'VALIDATION_ERROR');
        result = await files.receive(
          part.file,
          id,
          part.filename,
          part.mimetype,
          session,
          controller.signal,
        );
      }
      liveMutation(req);
      if (controller.signal.aborted) throw new ApiError(409, 'UPLOAD_CANCELLED');
      if (!result) throw new ApiError(400, 'VALIDATION_ERROR');
      return reply.code(201).send(result);
    } catch (error) {
      files.discard(id);
      if ((error as NodeJS.ErrnoException).code === 'ENOSPC') throw new ApiError(507, 'NO_SPACE');
      throw error;
    } finally {
      req.raw.off('aborted', abort);
      files.active.delete(id);
    }
  });
  app.delete(prefix + '/files/uploads/:id', (req, reply) => {
    files.cancel(idOf(req), auth(req).sessionId);
    return reply.code(204).send();
  });
  const trackDownload = (req: FastifyRequest, reply: FastifyReply) => {
    const id = auth(req).sessionId;
    const set = activeDownloads.get(id) ?? new Set();
    set.add(reply);
    activeDownloads.set(id, set);
    reply.raw.once('close', () => {
      set.delete(reply);
      if (!set.size) activeDownloads.delete(id);
    });
  };
  app.get(prefix + '/files/:id', (req) => files.get(idOf(req)));
  for (const mode of ['download', 'thumbnail', 'stream'] as const) {
    app.get(prefix + '/files/:id/' + mode, (req, reply) => {
      trackDownload(req, reply);
      return files.send(idOf(req), mode, req.headers.range, reply);
    });
  }
  app.post(prefix + '/files/download-archive', (req, reply) => {
    const ids = parse(z.object({ ids: z.array(uuid).min(1).max(1000) }), req.body).ids;
    trackDownload(req, reply);
    archives++;
    return files.archive(ids, reply, () => {
      archives--;
    });
  });
  app.post(prefix + '/share', async (req, reply) => {
    const site = req.headers['sec-fetch-site'],
      mode = req.headers['sec-fetch-mode'],
      dest = req.headers['sec-fetch-dest'];
    if (!['none', 'same-origin'].includes(site ?? '') || mode !== 'navigate' || dest !== 'document')
      throw new ApiError(403, 'UNTRUSTED_ORIGIN');
    const owner = auth(req).sessionId,
      uploads: Transfer[] = [],
      text: string[] = [];
    try {
      for await (const part of req.parts({
        limits: { files: 20, parts: 25, fileSize: config.maxBytes + 1 },
      })) {
        if (part.type === 'field') {
          if (['title', 'text', 'url'].includes(part.fieldname) && typeof part.value === 'string')
            text.push(part.value);
          continue;
        }
        const id = randomUUID(),
          controller = files.start(id, owner);
        try {
          uploads.push(
            await files.receive(part.file, id, part.filename, part.mimetype, owner, controller.signal),
          );
        } finally {
          files.active.delete(id);
        }
      }
      liveMutation(req);
      const id = randomUUID();
      incomingShares.set(id, {
        owner,
        created: Date.now(),
        text: text.join('\n').slice(0, 200_000),
        uploads,
      });
      return reply.redirect('/?share=' + id, 303);
    } catch (error) {
      for (const file of uploads) files.discard(file.id);
      throw error;
    }
  });
  app.post(prefix + '/share/:id', (req) => {
    const id = idOf(req),
      staged = incomingShares.get(id);
    if (!staged || staged.owner !== auth(req).sessionId) throw new ApiError(404, 'NOT_FOUND');
    incomingShares.delete(id);
    return { text: staged.text, uploads: staged.uploads };
  });
  app.get(prefix + '/settings', () => store.getSettings());
  app.patch(prefix + '/settings', (req) => {
    const input = parse(settingsInput, req.body);
    store.transaction(() => {
      for (const [key, value] of Object.entries(input)) if (value) store.setSetting(key, value);
    });
    emit('settings:updated', 'settings', auth(req).deviceId);
    return store.getSettings();
  });
  app.get(prefix + '/storage/stats', () => files.stats());
  app.get(prefix + '/network/info', () => {
    const lanBound = !loopback(config.HOST) && config.HOST !== 'localhost';
    const ips = lan(),
      scheme = config.tls ? 'https' : 'http';
    const urls = (lanBound ? ips : []).map((ip) => `${scheme}://${ip}:${port()}`);
    if (config.publicUrl) urls.unshift(config.publicUrl.origin);
    if (!urls.length || (loopback(config.HOST) && !config.publicUrl))
      urls.unshift(`${scheme}://localhost:${port()}`);
    return { ips, urls: [...new Set(urls)], secure: config.secure, port: port(), lanBound };
  });
  app.get(prefix + '/diagnostics', () => ({
    version: '1.0.0',
    runtime: process.version,
    search: store.fts ? 'fts5-trigram' : 'sqlite-substring',
    realtime: realtime.sockets.sockets.size,
    tls: config.secure,
    maintenance,
  }));
  const exportBackup = async (req: FastifyRequest, reply: FastifyReply) => {
    if (maintenance) throw new ApiError(503, 'MAINTENANCE');
    maintenance = true;
    try {
      const stream = await backups.export();
      stream.once('error', () => {
        maintenance = false;
      });
      reply.raw.once('close', () => {
        stream.abort();
        stream.destroy();
        maintenance = false;
      });
      trackDownload(req, reply);
      return reply
        .type('application/zip')
        .header('Content-Disposition', disposition('localshare-backup.zip'))
        .send(stream);
    } catch (error) {
      maintenance = false;
      throw error;
    }
  };
  app.post(prefix + '/backup/export', exportBackup);
  app.post(prefix + '/downloads', (req) => {
    const input = parse(z.object({ ids: z.array(uuid).min(1).max(1000).optional() }), req.body);
    const id = randomUUID();
    tickets.set(id, { owner: auth(req).sessionId, created: Date.now(), ids: input.ids });
    return { url: prefix + '/downloads/' + id };
  });
  app.get(prefix + '/downloads/:id', (req, reply) => {
    const id = idOf(req),
      ticket = tickets.get(id);
    if (!ticket || ticket.owner !== auth(req).sessionId || Date.now() - ticket.created > 60_000)
      throw new ApiError(404, 'NOT_FOUND');
    tickets.delete(id);
    if (!ticket.ids) return exportBackup(req, reply);
    if (maintenance) throw new ApiError(503, 'MAINTENANCE');
    trackDownload(req, reply);
    archives++;
    return files.archive(ticket.ids, reply, () => {
      archives--;
    });
  });
  for (const restore of [false, true]) {
    app.post(prefix + '/backup/' + (restore ? 'restore' : 'validate'), async (req, reply) => {
      const dir = await mkdtemp(join(files.temp, 'restore-'));
      let ownsLock = false;
      try {
        let path: string | undefined,
          pin = '',
          confirmation = '';
        for await (const part of req.parts({
          limits: { files: 1, parts: 4, fields: 2, fileSize: 100 * 1024 ** 3 + 1 },
        })) {
          if (part.type === 'file' && part.fieldname === 'archive')
            path = await backups.stage(part.file, dir);
          if (part.type === 'field' && part.fieldname === 'pin' && typeof part.value === 'string')
            pin = part.value;
          if (part.type === 'field' && part.fieldname === 'confirm' && typeof part.value === 'string')
            confirmation = part.value;
        }
        if (!path) throw new ApiError(400, 'INVALID_BACKUP');
        const validated = await backups.validate(path, dir);
        if (restore) {
          const current = liveMutation(req);
          if (confirmation !== 'RESTORE') throw new ApiError(400, 'CONFIRM_RESTORE');
          parse(pinSchema, pin);
          if (archives) throw new ApiError(503, 'MAINTENANCE');
          maintenance = true;
          ownsLock = true;
          const sessions = store.all<{ id: string }>('SELECT id FROM sessions WHERE revoked_at IS NULL');
          await backups.restore(validated, dir, pin);
          sessions.forEach(({ id }) => revoked(id));
          emit('server:status', 'restored', current.deviceId);
          try {
            files.sweep();
          } catch (error) {
            app.log.warn({ kind: (error as Error).name }, 'Orphan cleanup deferred');
          }
          reply.header('Set-Cookie', cookie(config));
        }
        return {
          valid: true,
          restored: restore,
          createdAt: validated.manifest.createdAt,
          files: validated.blobs.length,
        };
      } finally {
        if (ownsLock) maintenance = false;
        await rm(dir, { recursive: true, force: true });
      }
    });
  }

  const frontend = options.frontend ?? resolve('dist/web');
  if (existsSync(frontend)) {
    void app.register(assets, {
      root: frontend,
      wildcard: false,
      index: false,
      setHeaders(res, path) {
        res.setHeader(
          'Cache-Control',
          path.includes('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
        );
      },
    });
    app.setNotFoundHandler((req, reply) => {
      if (
        req.url.startsWith('/api/') ||
        req.url.startsWith('/socket.io/') ||
        req.method !== 'GET' ||
        /\.[a-z0-9]+(?:\?|$)/i.test(req.url)
      ) {
        return reply
          .code(404)
          .send({ error: { code: 'NOT_FOUND', message: 'Not found', requestId: req.id } });
      }
      reply.header('Cache-Control', 'no-cache');
      return reply.sendFile('index.html');
    });
  }
  app.addHook('preClose', () => {
    clearInterval(tick);
    realtime.disconnectSockets(true);
    realtime.engine.close();
  });
  app.addHook('onClose', () => {
    store.db.close();
  });
  return { app, store, files, bootstrap: () => bootstrap };
}
function httpOptions(config: Config) {
  return {
    logger:
      config.LOG_LEVEL === 'silent'
        ? false
        : {
            level: config.LOG_LEVEL,
            redact: ['req.headers.cookie', 'req.headers.authorization', 'res.headers["set-cookie"]'],
          },
    logController: new LogController({ disableRequestLogging: true }),
    genReqId: () => randomUUID(),
    bodyLimit: 1024 ** 2,
    requestTimeout: 0,
    connectionTimeout: 120_000,
  };
}
