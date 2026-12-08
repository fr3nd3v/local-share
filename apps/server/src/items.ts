import { randomUUID } from 'node:crypto';
import type { SQLInputValue } from 'node:sqlite';
import { z } from 'zod';
import {
  feedQuery,
  itemCreate,
  itemPatch,
  tagInput,
  validLink,
  type Feed,
  type Item,
  type Kind,
  type Tag,
} from '../../../packages/shared/src/contracts.js';
import { now, normalize, type Store } from './db.js';
import { attachmentKind, type Files } from './files.js';
import { ApiError, parse, type Auth } from './security.js';

type DbItem = Omit<Item, 'attachments' | 'tags' | 'pinned' | 'favorite'> & {
  pinned: number;
  favorite: number;
};
const select =
  'SELECT id,type,title,content,language,device_id deviceId,sender,pinned,favorite,version,created_at createdAt,updated_at updatedAt FROM items';
const cursorSchema = z.tuple([z.iso.datetime(), z.uuid()]);

export class Items {
  constructor(
    readonly store: Store,
    readonly files: Files,
  ) {}
  tags(id?: string) {
    return this.store.all<Tag>(
      `SELECT t.id,t.name,t.color,(SELECT count(*) FROM item_tags it WHERE it.tag_id=t.id) count
      FROM tags t ${id ? 'JOIN item_tags it ON it.tag_id=t.id WHERE it.item_id=?' : ''} ORDER BY t.normalized_name,t.id`,
      ...(id ? [id] : []),
    );
  }
  private read(row: DbItem): Item {
    return {
      ...row,
      pinned: Boolean(row.pinned),
      favorite: Boolean(row.favorite),
      attachments: this.files.list(row.id),
      tags: this.tags(row.id),
    };
  }
  get(id: string, onlyNote = false) {
    const row = this.store.get<DbItem>(select + ' WHERE id=?', id);
    if (!row || (onlyNote && row.type !== 'note')) throw new ApiError(404, 'NOT_FOUND');
    return this.read(row);
  }
  list(query: unknown, onlyNote = false): Feed {
    const q = parse(feedQuery, query);
    const clauses: string[] = [],
      params: SQLInputValue[] = [];
    const add = (sql: string, value: SQLInputValue) => {
      clauses.push(sql);
      params.push(value);
    };
    if (q.type || onlyNote) add('type=?', onlyNote ? 'note' : q.type!);
    if (q.visual)
      clauses.push(
        "EXISTS (SELECT 1 FROM attachments a JOIN file_blobs b ON a.sha256=b.sha256 WHERE a.item_id=items.id AND (b.thumbnail=1 OR b.mime IN ('image/jpeg','image/png','image/gif','image/webp','image/avif','video/mp4','video/webm','video/ogg')))",
      );
    if (q.hasFiles) clauses.push('EXISTS (SELECT 1 FROM attachments a WHERE a.item_id=items.id)');
    if (q.device) add('device_id=?', q.device);
    if (q.tag)
      add('EXISTS (SELECT 1 FROM item_tags it WHERE it.item_id=items.id AND it.tag_id=?)', q.tag);
    if (q.from) add('created_at>=?', q.from);
    if (q.to) add('created_at<=?', q.to);
    if (q.pinned) add('pinned=?', Number(q.pinned === 'true'));
    if (q.favorite) add('favorite=?', Number(q.favorite === 'true'));
    if (q.q) {
      const needle = normalize(q.q);
      if (this.store.fts && Array.from(needle).length >= 3)
        add(
          'id IN (SELECT id FROM item_search WHERE item_search MATCH ?)',
          '"' + needle.replaceAll('"', '""') + '"',
        );
      else add('instr(search_text,?)>0', needle);
    }
    if (q.cursor) {
      try {
        const [date, id] = cursorSchema.parse(JSON.parse(Buffer.from(q.cursor, 'base64url').toString()));
        const compare = q.sort === 'asc' ? '>' : '<';
        clauses.push(`(created_at,id) ${compare} (?,?)`);
        params.push(date, id);
      } catch {
        throw new ApiError(400, 'INVALID_CURSOR');
      }
    }
    const rows = this.store.all<DbItem>(
      `${select} ${clauses.length ? 'WHERE ' + clauses.join(' AND ') : ''}
      ORDER BY created_at ${q.sort},id ${q.sort} LIMIT ?`,
      ...params,
      q.limit + 1,
    );
    const items = rows.slice(0, q.limit).map((row) => this.read(row));
    const last = items.at(-1);
    return {
      items,
      nextCursor:
        rows.length > q.limit && last
          ? Buffer.from(JSON.stringify([last.createdAt, last.id])).toString('base64url')
          : null,
    };
  }
  private setTags(id: string, tags: string[]) {
    this.store.run('DELETE FROM item_tags WHERE item_id=?', id);
    for (const tag of new Set(tags)) {
      if (!this.store.get('SELECT 1 FROM tags WHERE id=?', tag)) throw new ApiError(400, 'UNKNOWN_TAG');
      this.store.run('INSERT INTO item_tags VALUES(?,?)', id, tag);
    }
  }
  create(body: unknown, auth: Auth, key: string | undefined, note: boolean) {
    const operation = note ? 'note:create' : 'item:create';
    if (key) {
      const prior = this.store.get<{ operation: string; result_reference: string }>(
        'SELECT operation,result_reference FROM mutation_keys WHERE device_id=? AND mutation_key=? AND expires_at>?',
        auth.deviceId,
        key,
        now(),
      );
      if (prior) {
        if (prior.operation !== operation) throw new ApiError(409, 'MUTATION_KEY_USED');
        return { item: this.get(prior.result_reference), created: false };
      }
    }
    const input = parse(
      itemCreate,
      note ? { ...(typeof body === 'object' && body ? body : {}), type: 'note' } : body,
    );
    const files = this.files.selected(input.uploads, auth.sessionId);
    const content = input.content ?? '';
    const type: Kind =
      input.type ??
      (files.length ? attachmentKind(files[0].mime) : validLink(content.trim()) ? 'link' : 'text');
    if (type === 'link' && !validLink(content.trim())) throw new ApiError(400, 'INVALID_LINK');
    if (['file', 'image', 'video', 'audio'].includes(type) && !files.length)
      throw new ApiError(400, 'UPLOAD_NOT_FOUND');
    const id = randomUUID(),
      date = now();
    this.store.transaction(() => {
      this.store.run(
        'INSERT INTO items(id,type,title,content,language,device_id,sender,pinned,favorite,version,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,1,?,?)',
        id,
        type,
        input.title ?? '',
        type === 'link' ? content.trim() : content,
        input.language ?? 'auto',
        auth.deviceId,
        auth.name,
        Number(input.pinned ?? false),
        Number(input.favorite ?? false),
        date,
        date,
      );
      this.setTags(id, input.tags ?? []);
      for (const file of files) this.files.attach(file, id);
      this.store.index(id);
      if (key)
        this.store.run(
          'INSERT OR REPLACE INTO mutation_keys VALUES(?,?,?,?,?,?)',
          auth.deviceId,
          key,
          operation,
          id,
          date,
          new Date(Date.now() + 86_400_000).toISOString(),
        );
    });
    for (const file of files) this.files.discard(file.id);
    return { item: this.get(id), created: true };
  }
  patch(id: string, body: unknown, onlyNote: boolean) {
    const patch = parse(itemPatch, body);
    const current = this.get(id, onlyNote);
    if (current.version !== patch.version) throw new ApiError(409, 'VERSION_CONFLICT', current);
    const next = { ...current, ...patch };
    if (current.type === 'link' && !validLink(next.content.trim()))
      throw new ApiError(400, 'INVALID_LINK');
    this.store.transaction(() => {
      this.store.run(
        'UPDATE items SET title=?,content=?,language=?,pinned=?,favorite=?,version=version+1,updated_at=? WHERE id=?',
        next.title,
        current.type === 'link' ? next.content.trim() : next.content,
        next.language,
        Number(next.pinned),
        Number(next.favorite),
        now(),
        id,
      );
      if (patch.tags) this.setTags(id, patch.tags);
      this.store.index(id);
    });
    return { item: this.get(id), previous: current };
  }
  remove(id: string, onlyNote: boolean) {
    const current = this.get(id, onlyNote);
    this.store.transaction(() => {
      this.store.run('DELETE FROM items WHERE id=?', id);
      this.store.index(id);
    });
    this.files.prune(current.attachments.map((file) => file.sha256));
    return current;
  }
  tag(body: unknown, id?: string) {
    const value = parse(tagInput, body),
      normalized = normalize(value.name),
      date = now();
    if (this.store.get('SELECT 1 FROM tags WHERE normalized_name=? AND id<>?', normalized, id ?? ''))
      throw new ApiError(409, 'TAG_EXISTS');
    const key = id ?? randomUUID();
    this.store.transaction(() => {
      if (id) {
        if (
          !this.store.run(
            'UPDATE tags SET name=?,normalized_name=?,color=?,updated_at=? WHERE id=?',
            value.name,
            normalized,
            value.color,
            date,
            id,
          ).changes
        )
          throw new ApiError(404, 'NOT_FOUND');
        for (const item of this.store.all<{ item_id: string }>(
          'SELECT item_id FROM item_tags WHERE tag_id=?',
          id,
        ))
          this.store.index(item.item_id);
      } else
        this.store.run(
          'INSERT INTO tags VALUES(?,?,?,?,?,?)',
          key,
          value.name,
          normalized,
          value.color,
          date,
          date,
        );
    });
    return this.tags().find((tag) => tag.id === key)!;
  }
  removeTag(id: string) {
    this.store.transaction(() => {
      const affected = this.store.all<{ item_id: string }>(
        'SELECT item_id FROM item_tags WHERE tag_id=?',
        id,
      );
      if (!this.store.run('DELETE FROM tags WHERE id=?', id).changes)
        throw new ApiError(404, 'NOT_FOUND');
      for (const item of affected) {
        this.store.run(
          'UPDATE items SET version=version+1,updated_at=? WHERE id=?',
          now(),
          item.item_id,
        );
        this.store.index(item.item_id);
      }
    });
  }
}
