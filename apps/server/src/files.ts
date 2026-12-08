import { createHash } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  rmSync,
  statfsSync,
  statSync,
} from 'node:fs';
import { open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { FastifyReply } from 'fastify';
import { fileTypeFromBuffer } from 'file-type';
import sharp from 'sharp';
import archiver from 'archiver';
import { now, type Store } from './db.js';
import type { Config } from './config.js';
import { ApiError } from './security.js';
import type { Attachment, Kind } from '../../../packages/shared/src/contracts.js';

const images = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/avif']);
const media = new Set([
  'video/mp4',
  'video/webm',
  'video/ogg',
  'audio/mpeg',
  'audio/mp4',
  'audio/ogg',
  'audio/wav',
  'audio/webm',
  'audio/flac',
]);
export const isInline = (mime: string) => images.has(mime) || media.has(mime);
export function attachmentKind(mime: string): Kind {
  if (images.has(mime)) return 'image';
  if (media.has(mime)) return mime.startsWith('video/') ? 'video' : 'audio';
  return 'file';
}
export function sanitizeName(value: string) {
  const clean =
    value
      .split(/[\\/]/)
      .at(-1)
      ?.normalize('NFC')
      .replace(/[\p{Cc}\p{Cf}<>:"|?*]/gu, '_')
      .trim()
      .replace(/^\.+|[. ]+$/g, '') ?? '';
  return Array.from(clean).slice(0, 180).join('') || 'download';
}
export const disposition = (name: string, inline = false) =>
  `${inline ? 'inline' : 'attachment'}; filename="download"; filename*=UTF-8''${encodeURIComponent(sanitizeName(name)).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}`;
export function parseRange(value: string, size: number) {
  const range = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!range || size === 0 || (!range[1] && !range[2])) return;
  const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
  const end = range[1] && range[2] ? Math.min(size - 1, Number(range[2])) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= size || start > end) return;
  return { start, end };
}
type Pending = Attachment & { sessionId: string; created: number; declared: string };
type DbFile = Omit<Attachment, 'thumbnail'> & { thumbnail: number };
const metadata = `SELECT a.id,a.original_name originalName,b.size,b.sha256,b.mime,b.thumbnail,b.width,b.height
  FROM attachments a JOIN file_blobs b ON a.sha256=b.sha256`;
const free = (path: string) => {
  const stat = statfsSync(path);
  return stat.bavail * stat.bsize;
};
export const digestFile = async (path: string) => {
  const value = createHash('sha256');
  for await (const chunk of createReadStream(path)) value.update(chunk);
  return value.digest('hex');
};

export class Files {
  readonly pending = new Map<string, Pending>();
  readonly active = new Map<string, { sessionId: string; abort: AbortController }>();
  readonly temp: string;
  readonly root: string;
  readonly thumbnails: string;
  constructor(
    readonly store: Store,
    readonly config: Config,
  ) {
    this.temp = join(config.root, 'temp');
    this.root = join(config.root, 'files');
    this.thumbnails = join(config.root, 'thumbnails');
    mkdirSync(this.temp, { recursive: true, mode: 0o700 });
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    mkdirSync(this.thumbnails, { recursive: true, mode: 0o700 });
    for (const name of readdirSync(this.temp))
      if (
        /^upload-[\da-f-]{36}(\.webp)?$/.test(name) ||
        /^(?:export|restore)-[a-zA-Z0-9]{6}$/.test(name)
      ) {
        rmSync(join(this.temp, name), { force: true, recursive: true });
      }
    this.sweep();
  }
  path(sha: string) {
    if (!/^[a-f0-9]{64}$/.test(sha)) throw new ApiError(400, 'INVALID_PATH');
    return join(this.root, sha.slice(0, 2), sha.slice(2, 4), sha);
  }
  thumb(sha: string) {
    this.path(sha);
    return join(this.thumbnails, sha + '.webp');
  }
  staging(id: string) {
    return join(this.temp, 'upload-' + id);
  }
  space(additional = 0) {
    if (free(this.config.root) < this.config.minFree + additional) throw new ApiError(507, 'NO_SPACE');
  }
  get(id: string) {
    const row = this.store.get<DbFile>(metadata + ' WHERE a.id=?', id);
    if (!row) throw new ApiError(404, 'NOT_FOUND');
    return { ...row, thumbnail: Boolean(row.thumbnail) };
  }
  list(item: string) {
    return this.store
      .all<DbFile>(metadata + ' WHERE a.item_id=? ORDER BY a.created_at,a.rowid', item)
      .map((row) => ({ ...row, thumbnail: Boolean(row.thumbnail) }));
  }
  start(id: string, sessionId: string) {
    if (this.active.has(id) || this.pending.has(id)) throw new ApiError(409, 'UPLOAD_ID_USED');
    if (this.active.size >= this.config.MAX_PARALLEL_UPLOADS) throw new ApiError(429, 'UPLOAD_BUSY');
    const abort = new AbortController();
    this.active.set(id, { sessionId, abort });
    return abort;
  }
  async receive(
    file: Readable,
    id: string,
    name: string,
    declared: string,
    sessionId: string,
    signal: AbortSignal,
  ) {
    const path = this.staging(id),
      digest = createHash('sha256');
    let size = 0,
      checked = 0;
    this.space();
    const limiter = new Transform({
      transform: (chunk: Buffer, _encoding, callback) => {
        size += chunk.length;
        if (size > this.config.maxBytes) return callback(new ApiError(413, 'FILE_TOO_LARGE'));
        try {
          if (checked === 0 || size - checked >= 1024 ** 2) {
            this.space(chunk.length);
            checked = size;
          }
          digest.update(chunk);
          callback(null, chunk);
        } catch (error) {
          callback(error as Error);
        }
      },
    });
    try {
      await pipeline(file, limiter, createWriteStream(path, { flags: 'wx', mode: 0o600 }), { signal });
      if ('truncated' in file && file.truncated) throw new ApiError(413, 'FILE_TOO_LARGE');
      this.space();
      const handle = await open(path, 'r');
      const sample = Buffer.alloc(Math.min(size, 64 * 1024));
      let length: number;
      try {
        length = (await handle.read(sample, 0, sample.length, 0)).bytesRead;
      } finally {
        await handle.close();
      }
      const detected = await fileTypeFromBuffer(sample.subarray(0, length)).catch(() => undefined);
      const mime = detected?.mime ?? 'application/octet-stream';
      let width: number | null = null,
        height: number | null = null,
        thumbnail = false;
      if (images.has(mime)) {
        try {
          const image = sharp(path, { limitInputPixels: 36_000_000, failOn: 'error' });
          const info = await image.metadata();
          width = info.width ?? null;
          height = info.height ?? null;
          await image
            .rotate()
            .resize(480, 480, { fit: 'inside', withoutEnlargement: true })
            .webp({ quality: 79 })
            .toFile(path + '.webp');
          thumbnail = true;
        } catch {
          await rm(path + '.webp', { force: true });
        }
      }
      signal.throwIfAborted();
      const entry = {
        id,
        originalName: sanitizeName(name),
        size,
        sha256: digest.digest('hex'),
        mime,
        width,
        height,
        thumbnail,
        sessionId,
        created: Date.now(),
        declared: declared.slice(0, 120),
      };
      this.pending.set(id, entry);
      return { id, name: entry.originalName, size, mime };
    } catch (error) {
      this.discard(id);
      if (signal.aborted) throw new ApiError(409, 'UPLOAD_CANCELLED');
      throw error;
    }
  }
  selected(ids: string[], session: string) {
    return [...new Set(ids)].map((id) => {
      const file = this.pending.get(id);
      if (!file || file.sessionId !== session) throw new ApiError(404, 'UPLOAD_NOT_FOUND');
      return file;
    });
  }
  attach(file: Pending, item: string) {
    const path = this.path(file.sha256);
    if (!existsSync(path)) {
      mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 });
      // Copy-on-link keeps the staged file available if the SQL transaction rolls back.
      linkStaged(this.staging(file.id), path);
    }
    if (file.thumbnail && !existsSync(this.thumb(file.sha256)))
      linkStaged(this.staging(file.id) + '.webp', this.thumb(file.sha256));
    this.store.run(
      `INSERT INTO file_blobs VALUES(?,?,?,?,?,?,?) ON CONFLICT(sha256) DO UPDATE SET
      thumbnail=max(thumbnail,excluded.thumbnail),width=coalesce(width,excluded.width),height=coalesce(height,excluded.height)`,
      file.sha256,
      file.size,
      file.mime,
      Number(file.thumbnail),
      file.width,
      file.height,
      now(),
    );
    this.store.run(
      'INSERT INTO attachments VALUES(?,?,?,?,?,?)',
      file.id,
      item,
      file.sha256,
      file.originalName,
      file.declared,
      now(),
    );
  }
  discard(id: string) {
    this.pending.delete(id);
    rmSync(this.staging(id), { force: true });
    rmSync(this.staging(id) + '.webp', { force: true });
  }
  cancel(id: string, session: string) {
    if (this.active.get(id)?.sessionId === session) this.active.get(id)?.abort.abort();
    if (this.pending.get(id)?.sessionId === session) this.discard(id);
  }
  expire() {
    for (const entry of this.pending.values())
      if (entry.created + 3_600_000 < Date.now()) this.discard(entry.id);
  }
  prune(shas: string[]) {
    for (const sha of shas) {
      if (this.store.get('SELECT 1 FROM attachments WHERE sha256=?', sha)) continue;
      this.store.run('DELETE FROM file_blobs WHERE sha256=?', sha);
      try {
        rmSync(this.path(sha), { force: true });
        rmSync(this.thumb(sha), { force: true });
      } catch (error) {
        if (!(error instanceof Error)) throw error; /* startup retries unreferenced files */
      }
    }
  }
  sweep() {
    this.prune(
      this.store
        .all<{ sha256: string }>(
          'SELECT sha256 FROM file_blobs WHERE NOT EXISTS (SELECT 1 FROM attachments WHERE attachments.sha256=file_blobs.sha256)',
        )
        .map((row) => row.sha256),
    );
    const known = new Set(
      this.store.all<{ sha256: string }>('SELECT sha256 FROM file_blobs').map((row) => row.sha256),
    );
    for (const shard of readdirSync(this.root, { withFileTypes: true })) {
      if (!shard.isDirectory() || !/^[a-f0-9]{2}$/.test(shard.name)) continue;
      for (const sub of readdirSync(join(this.root, shard.name), { withFileTypes: true })) {
        if (!sub.isDirectory() || !/^[a-f0-9]{2}$/.test(sub.name)) continue;
        for (const sha of readdirSync(join(this.root, shard.name, sub.name))) {
          if (/^[a-f0-9]{64}$/.test(sha) && sha.startsWith(shard.name + sub.name) && !known.has(sha))
            this.prune([sha]);
        }
      }
    }
    for (const name of readdirSync(this.thumbnails))
      if (/^[a-f0-9]{64}\.webp$/.test(name) && !known.has(name.slice(0, 64)))
        rmSync(join(this.thumbnails, name), { force: true });
  }
  send(
    id: string,
    mode: 'download' | 'thumbnail' | 'stream',
    range: string | undefined,
    reply: FastifyReply,
  ) {
    const file = this.get(id);
    const thumbnail = mode === 'thumbnail';
    if (thumbnail && !file.thumbnail) throw new ApiError(404, 'NOT_FOUND');
    const path = thumbnail ? this.thumb(file.sha256) : this.path(file.sha256);
    if (!existsSync(path)) throw new ApiError(404, 'FILE_MISSING');
    const inline = thumbnail || (mode === 'stream' && isInline(file.mime));
    const size = thumbnail ? statSync(path).size : file.size;
    reply
      .type(thumbnail ? 'image/webp' : inline ? file.mime : 'application/octet-stream')
      .header('Content-Disposition', disposition(file.originalName, inline))
      .header('Accept-Ranges', 'bytes');
    const part = range ? parseRange(range, size) : undefined;
    if (range && !part) {
      reply.header('Content-Range', `bytes */${size}`);
      throw new ApiError(416, 'INVALID_RANGE');
    }
    if (part) reply.code(206).header('Content-Range', `bytes ${part.start}-${part.end}/${size}`);
    reply.header('Content-Length', part ? part.end - part.start + 1 : size);
    return reply.send(createReadStream(path, { ...part, fd: openSync(path, 'r') }));
  }
  archive(ids: string[], reply: FastifyReply, finish: () => void) {
    try {
      const entries = [...new Set(ids)].map((id) => this.get(id));
      for (const entry of entries)
        if (!existsSync(this.path(entry.sha256))) throw new ApiError(404, 'FILE_MISSING');
      const archive = archiver('zip', { store: true, forceZip64: true });
      archive.on('error', (error) => archive.destroy(error));
      reply.raw.once('close', () => {
        archive.abort();
        finish();
      });
      for (const [index, file] of entries.entries())
        archive.file(this.path(file.sha256), { name: `${index + 1}-${file.originalName}` });
      void archive.finalize().catch((error) => archive.destroy(error));
      return reply
        .type('application/zip')
        .header('Content-Disposition', disposition('localshare-files.zip'))
        .send(archive);
    } catch (error) {
      finish();
      throw error;
    }
  }
  stats() {
    const sum = this.store.get<{ files: number; blobs: number }>(
      'SELECT coalesce(sum(size),0) files,count(*) blobs FROM file_blobs',
    )!;
    const logical = this.store.get<{ bytes: number }>(
      'SELECT coalesce(sum(b.size),0) bytes FROM attachments a JOIN file_blobs b ON a.sha256=b.sha256',
    )!.bytes;
    const directorySize = (dir: string) =>
      readdirSync(dir, { withFileTypes: true }).reduce(
        (acc, file) => acc + (file.isFile() ? statSync(join(dir, file.name)).size : 0),
        0,
      );
    return {
      ...sum,
      logical,
      saved: logical - sum.files,
      free: free(this.config.root),
      database: directorySize(join(this.config.root, 'database')),
      thumbnails: directorySize(this.thumbnails),
      temp: directorySize(this.temp),
      items: this.store.get<{ count: number }>('SELECT count(*) count FROM items')!.count,
      maxUpload: this.config.maxBytes,
      parallel: this.config.MAX_PARALLEL_UPLOADS,
    };
  }
}
import { linkSync } from 'node:fs';
export function linkStaged(from: string, to: string) {
  try {
    linkSync(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
}
