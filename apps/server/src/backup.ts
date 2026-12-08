import { backup, DatabaseSync } from 'node:sqlite';
import { createWriteStream, existsSync, mkdirSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import archiver from 'archiver';
import yauzl, { type Entry, type ZipFile } from 'yauzl';
import { z } from 'zod';
import { now, projectTables, versions, type Store } from './db.js';
import { digestFile, linkStaged, type Files } from './files.js';
import { ApiError, hashPin } from './security.js';

const checksum = z.string().regex(/^[a-f0-9]{64}$/);
const manifestSchema = z.object({
  format: z.literal('localshare'),
  version: z.literal(1),
  schema: z.literal(versions),
  createdAt: z.iso.datetime(),
  entries: z.record(z.string(), z.object({ sha256: checksum, size: z.number().int().nonnegative() })),
});
type Manifest = z.infer<typeof manifestSchema>;
const maxBackup = 100 * 1024 ** 3;
const maxManifest = 8 * 1024 ** 2;
type Blob = { sha256: string; size: number; thumbnail: number };
export const backupPath = (path: string) =>
  /^(?:manifest\.json|localshare\.sqlite|files\/[a-f0-9]{64}|thumbnails\/[a-f0-9]{64}\.webp)$/.test(
    path,
  );

export class Backups {
  constructor(
    readonly store: Store,
    readonly files: Files,
  ) {}
  private async snapshot(dir: string, clean: boolean) {
    const database = join(dir, 'localshare.sqlite');
    await backup(this.store.db, database);
    const copy = new DatabaseSync(database);
    try {
      copy.exec('PRAGMA journal_mode=DELETE');
      if (clean) {
        copy.exec(
          'PRAGMA secure_delete=ON; DELETE FROM sessions; DELETE FROM device_keys; DELETE FROM credentials; DELETE FROM mutation_keys; VACUUM',
        );
      }
    } finally {
      copy.close();
    }
    return database;
  }
  async export() {
    const dir = await mkdtemp(join(this.files.temp, 'export-'));
    const output = archiver('zip', { store: true, forceZip64: true });
    const cleanup = () => {
      void rm(dir, { recursive: true, force: true }).catch(() => undefined);
    };
    output.once('close', cleanup);
    try {
      const database = await this.snapshot(dir, true);
      const manifest: Manifest = {
        format: 'localshare',
        version: 1,
        schema: versions,
        createdAt: now(),
        entries: {},
      };
      const add = async (name: string, path: string, sha?: string) => {
        manifest.entries[name] = { size: statSync(path).size, sha256: sha ?? (await digestFile(path)) };
        output.file(path, { name, mode: 0o600 });
      };
      await add('localshare.sqlite', database);
      for (const blob of this.store.all<Blob>('SELECT sha256,size,thumbnail FROM file_blobs')) {
        await add('files/' + blob.sha256, this.files.path(blob.sha256), blob.sha256);
        if (blob.thumbnail)
          await add('thumbnails/' + blob.sha256 + '.webp', this.files.thumb(blob.sha256));
      }
      output.append(JSON.stringify(manifest), { name: 'manifest.json', mode: 0o600 });
      output.on('warning', (error) => output.destroy(error));
      void output.finalize().catch((error) => output.destroy(error));
      return output;
    } catch (error) {
      output.destroy();
      await rm(dir, { recursive: true, force: true });
      throw error;
    }
  }
  async stage(stream: Readable, dir: string) {
    let count = 0;
    const limiter = new Transform({
      transform: (chunk: Buffer, _encoding, callback) => {
        try {
          count += chunk.length;
          if (count > maxBackup) throw new ApiError(413, 'BACKUP_TOO_LARGE');
          this.files.space(chunk.length);
          callback(null, chunk);
        } catch (error) {
          callback(error as Error);
        }
      },
    });
    const path = join(dir, 'archive.zip');
    await pipeline(stream, limiter, createWriteStream(path, { flags: 'wx', mode: 0o600 }));
    if ('truncated' in stream && stream.truncated) throw new ApiError(413, 'BACKUP_TOO_LARGE');
    return path;
  }
  async validate(path: string, dir: string) {
    let zip: ZipFile | undefined;
    try {
      zip = await new Promise<ZipFile>((resolve, reject) =>
        yauzl.open(
          path,
          { lazyEntries: true, autoClose: false, strictFileNames: true, validateEntrySizes: true },
          (error, value) => (error ? reject(error) : resolve(value)),
        ),
      );
      const archive = zip;
      if (archive.entryCount < 2 || archive.entryCount > 100_000)
        throw new ApiError(400, 'INVALID_BACKUP');
      const entries: Entry[] = [];
      await new Promise<void>((resolve, reject) => {
        archive.once('error', reject);
        archive.once('end', resolve);
        archive.on('entry', (entry: Entry) => {
          entries.push(entry);
          archive.readEntry();
        });
        archive.readEntry();
      });
      const seen = new Set<string>();
      let total = 0;
      for (const entry of entries) {
        const name = entry.fileName;
        const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
        if (
          !backupPath(name) ||
          seen.has(name) ||
          (mode !== 0 && mode !== 0o100000) ||
          entry.generalPurposeBitFlag & 1
        )
          throw new ApiError(400, 'INVALID_BACKUP');
        if (
          (name === 'manifest.json' && entry.uncompressedSize > maxManifest) ||
          entry.uncompressedSize > maxBackup
        )
          throw new ApiError(413, 'BACKUP_TOO_LARGE');
        total += entry.uncompressedSize;
        seen.add(name);
      }
      if (!seen.has('manifest.json') || !seen.has('localshare.sqlite'))
        throw new ApiError(400, 'INVALID_BACKUP');
      if (total > maxBackup) throw new ApiError(413, 'BACKUP_TOO_LARGE');
      this.files.space(total);
      const entryStream = (entry: Entry) =>
        new Promise<Readable>((resolve, reject) =>
          archive.openReadStream(entry, (error, source) => (error ? reject(error) : resolve(source))),
        );
      const manifestEntry = entries.find((entry) => entry.fileName === 'manifest.json')!;
      await pipeline(
        await entryStream(manifestEntry),
        createWriteStream(join(dir, 'manifest.json'), { flags: 'wx', mode: 0o600 }),
      );
      const manifest = manifestSchema.parse(
        JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8')),
      );
      if (Object.keys(manifest.entries).length !== entries.length - 1)
        throw new ApiError(400, 'INVALID_BACKUP');
      await mkdir(join(dir, 'files'));
      await mkdir(join(dir, 'thumbnails'));
      for (const entry of entries) {
        if (entry === manifestEntry) continue;
        const expected = manifest.entries[entry.fileName];
        if (!expected || expected.size !== entry.uncompressedSize)
          throw new ApiError(400, 'INVALID_BACKUP');
        const digest = createHash('sha256');
        const verify = new Transform({
          transform(chunk: Buffer, _encoding, cb) {
            digest.update(chunk);
            cb(null, chunk);
          },
        });
        await pipeline(
          await entryStream(entry),
          verify,
          createWriteStream(join(dir, entry.fileName), { flags: 'wx', mode: 0o600 }),
        );
        const actual = digest.digest('hex');
        if (
          actual !== expected.sha256 ||
          (entry.fileName.startsWith('files/') && actual !== entry.fileName.slice(6))
        )
          throw new ApiError(400, 'INVALID_BACKUP');
      }
      const database = join(dir, 'localshare.sqlite');
      const db = new DatabaseSync(database, { readOnly: true, allowExtension: false });
      try {
        db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON');
        if (db.prepare('PRAGMA user_version').get()?.user_version !== versions)
          throw new ApiError(400, 'INVALID_BACKUP');
        for (const table of projectTables) {
          const schema = db.prepare('SELECT type,sql FROM sqlite_master WHERE name=?').get(table);
          const live = this.store.get<{ sql: string }>(
            'SELECT sql FROM sqlite_master WHERE name=?',
            table,
          );
          if (schema?.type !== 'table' || schema.sql !== live?.sql)
            throw new ApiError(400, 'INVALID_BACKUP');
        }
        if (
          db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok' ||
          db.prepare('PRAGMA foreign_key_check').get()
        )
          throw new ApiError(400, 'INVALID_BACKUP');
        const blobs = db
          .prepare('SELECT sha256,size,thumbnail FROM file_blobs')
          .all() as unknown as Blob[];
        if (
          blobs.some(
            (blob) =>
              !checksum.safeParse(blob.sha256).success ||
              manifest.entries['files/' + blob.sha256]?.size !== blob.size ||
              (blob.thumbnail && !manifest.entries['thumbnails/' + blob.sha256 + '.webp']),
          )
        )
          throw new ApiError(400, 'INVALID_BACKUP');
        if (
          Object.keys(manifest.entries).length !==
          1 + blobs.reduce((count, blob) => count + 1 + Number(Boolean(blob.thumbnail)), 0)
        )
          throw new ApiError(400, 'INVALID_BACKUP');
        return { manifest, database, blobs };
      } finally {
        db.close();
      }
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(400, 'INVALID_BACKUP');
    } finally {
      zip?.close();
    }
  }
  async restore(data: Awaited<ReturnType<Backups['validate']>>, dir: string, pin: string) {
    const pinHash = await hashPin(pin);
    const recoveryRoot = join(this.files.config.root, 'recovery');
    mkdirSync(recoveryRoot, { recursive: true, mode: 0o700 });
    const protection = await mkdtemp(join(recoveryRoot, 'before-restore-'));
    await this.snapshot(protection, true);
    for (const sub of ['files', 'thumbnails']) mkdirSync(join(protection, sub), { mode: 0o700 });
    for (const file of this.store.all<Blob>('SELECT sha256,size,thumbnail FROM file_blobs')) {
      linkStaged(this.files.path(file.sha256), join(protection, 'files', file.sha256));
      if (file.thumbnail)
        linkStaged(this.files.thumb(file.sha256), join(protection, 'thumbnails', file.sha256 + '.webp'));
    }
    for (const file of data.blobs) {
      const dest = this.files.path(file.sha256);
      mkdirSync(join(dest, '..'), { recursive: true, mode: 0o700 });
      if (existsSync(dest) && (await digestFile(dest)) !== file.sha256)
        throw new ApiError(409, 'STORAGE_CORRUPT');
      linkStaged(join(dir, 'files', file.sha256), dest);
      if (file.thumbnail)
        linkStaged(join(dir, 'thumbnails', file.sha256 + '.webp'), this.files.thumb(file.sha256));
    }
    this.store.run('ATTACH DATABASE ? AS restored', data.database);
    try {
      this.store.transaction(() => {
        for (const table of [...projectTables].reverse()) this.store.run(`DELETE FROM main.${table}`);
        for (const table of projectTables)
          this.store.run(`INSERT INTO main.${table} SELECT * FROM restored.${table}`);
        this.store.run('DELETE FROM sessions');
        this.store.run('DELETE FROM mutation_keys');
        this.store.run('DELETE FROM credentials');
        this.store.run('INSERT INTO credentials VALUES(1,?,?,?)', pinHash, now(), now());
        if (this.store.fts) {
          this.store.run('DELETE FROM item_search');
          this.store.run('INSERT INTO item_search(id,body) SELECT id,search_text FROM items');
        }
      });
    } finally {
      this.store.run('DETACH DATABASE restored');
    }
  }
}
