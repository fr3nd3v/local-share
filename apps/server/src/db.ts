import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { drizzle } from 'drizzle-orm/sqlite-proxy';
import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { eq } from 'drizzle-orm';

export const appSettings = sqliteTable('app_settings', {
  key: text().primaryKey(),
  value: text().notNull(),
  updatedAt: text('updated_at').notNull(),
});
const migrations = [
  `
CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE credentials (id INTEGER PRIMARY KEY CHECK(id=1), pin_hash TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE devices (id TEXT PRIMARY KEY, name TEXT NOT NULL, device_type TEXT NOT NULL, created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, revoked_at TEXT);
CREATE TABLE sessions (id TEXT PRIMARY KEY, device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  token_hash TEXT UNIQUE NOT NULL, created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, expires_at TEXT NOT NULL, revoked_at TEXT);
CREATE INDEX session_device ON sessions(device_id);
CREATE TABLE items (id TEXT PRIMARY KEY, type TEXT NOT NULL CHECK(type IN ('text','link','file','image','video','audio','code','note')),
  title TEXT NOT NULL, content TEXT NOT NULL, language TEXT NOT NULL, device_id TEXT NOT NULL, sender TEXT NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0, favorite INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, search_text TEXT NOT NULL DEFAULT '');
CREATE INDEX items_date ON items(created_at,id);
CREATE INDEX items_type ON items(type,created_at,id);
CREATE INDEX items_device ON items(device_id,created_at,id);
CREATE INDEX items_pinned ON items(pinned,created_at,id);
CREATE INDEX items_favorite ON items(favorite,created_at,id);
CREATE TABLE file_blobs (sha256 TEXT PRIMARY KEY, size INTEGER NOT NULL CHECK(size>=0), mime TEXT NOT NULL,
  thumbnail INTEGER NOT NULL DEFAULT 0, width INTEGER, height INTEGER, created_at TEXT NOT NULL);
CREATE TABLE attachments (id TEXT PRIMARY KEY, item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  sha256 TEXT NOT NULL REFERENCES file_blobs(sha256), original_name TEXT NOT NULL, declared_mime TEXT, created_at TEXT NOT NULL);
CREATE INDEX attachments_item ON attachments(item_id);
CREATE INDEX attachments_blob ON attachments(sha256);
CREATE TABLE tags (id TEXT PRIMARY KEY, name TEXT NOT NULL, normalized_name TEXT UNIQUE NOT NULL, color TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE item_tags (item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE, tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE, PRIMARY KEY(item_id,tag_id));
CREATE INDEX item_tags_tag ON item_tags(tag_id,item_id);
CREATE TABLE mutation_keys (device_id TEXT NOT NULL, mutation_key TEXT NOT NULL, operation TEXT NOT NULL,
  result_reference TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, PRIMARY KEY(device_id,mutation_key));
`,
  `
CREATE TABLE device_keys (token_hash TEXT PRIMARY KEY, device_id TEXT NOT NULL UNIQUE REFERENCES devices(id) ON DELETE CASCADE);
`,
];

export const settingsDefaults = { name: 'LocalShare', date: 'medium' };
export const projectTables = [
  'app_settings',
  'devices',
  'items',
  'file_blobs',
  'attachments',
  'tags',
  'item_tags',
] as const;
export const now = () => new Date().toISOString();
export const normalize = (value: string) => value.normalize('NFKC').toLowerCase();
export const versions = migrations.length;

export class Store {
  readonly db: DatabaseSync;
  readonly orm;
  readonly fts: boolean;
  constructor(readonly root: string) {
    mkdirSync(join(root, 'database'), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(root, 'database', 'localshare.sqlite'));
    this.orm = drizzle(
      async () => {
        throw new Error('Use SQLite prepared statements for execution');
      },
      { schema: { appSettings } },
    );
    this.db.exec(
      'PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA trusted_schema=OFF',
    );
    const version = this.get<{ user_version: number }>('PRAGMA user_version')?.user_version ?? 0;
    if (version > versions) throw new Error('Database was created by a newer LocalShare');
    migrations.slice(version).forEach((sql, index) =>
      this.transaction(() => {
        this.db.exec(sql);
        this.db.exec(`PRAGMA user_version=${version + index + 1}`);
      }),
    );
    try {
      this.db.exec(
        "CREATE VIRTUAL TABLE IF NOT EXISTS item_search USING fts5(id UNINDEXED, body, tokenize='trigram case_sensitive 1')",
      );
      this.fts = true;
      if (!this.get('SELECT 1 FROM item_search LIMIT 1')) {
        this.db.exec('INSERT INTO item_search(id,body) SELECT id,search_text FROM items');
      }
    } catch (error) {
      if (!(error instanceof Error) || !/no such module|no such tokenizer/.test(error.message))
        throw error;
      this.fts = false;
    }
  }
  get<T>(sql: string, ...args: SQLInputValue[]): T | undefined {
    return this.db.prepare(sql).get(...args) as T | undefined;
  }
  all<T>(sql: string, ...args: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...args) as T[];
  }
  run(sql: string, ...args: SQLInputValue[]) {
    return this.db.prepare(sql).run(...args);
  }
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  getSettings() {
    const query = this.orm
      .select({ key: appSettings.key, value: appSettings.value })
      .from(appSettings)
      .toSQL();
    return {
      ...settingsDefaults,
      ...Object.fromEntries(
        this.all<{ key: string; value: string }>(query.sql).map((row) => [row.key, row.value]),
      ),
    };
  }
  setSetting(key: string, value: string) {
    const query = this.orm
      .insert(appSettings)
      .values({ key, value, updatedAt: now() })
      .onConflictDoUpdate({
        target: appSettings.key,
        set: { value, updatedAt: now() },
        where: eq(appSettings.key, key),
      })
      .toSQL();
    this.run(query.sql, ...(query.params as SQLInputValue[]));
  }
  index(id: string) {
    const item = this.get<{ title: string; content: string }>(
      'SELECT title,content FROM items WHERE id=?',
      id,
    );
    if (this.fts) this.run('DELETE FROM item_search WHERE id=?', id);
    if (!item) return;
    const names = this.all<{ name: string }>(
      'SELECT original_name name FROM attachments WHERE item_id=? UNION ALL SELECT t.name FROM tags t JOIN item_tags it ON t.id=it.tag_id WHERE it.item_id=?',
      id,
      id,
    );
    const body = normalize([item.title, item.content, ...names.map((row) => row.name)].join('\n'));
    this.run('UPDATE items SET search_text=? WHERE id=?', body, id);
    if (this.fts) this.run('INSERT INTO item_search(id,body) VALUES(?,?)', id, body);
  }
}
