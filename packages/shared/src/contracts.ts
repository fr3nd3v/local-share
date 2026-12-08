import { z } from 'zod';

import { languages, types } from './content.js';
export { languages, types, validLink } from './content.js';
export const kind = z.enum(types);
export const uuid = z.uuid();
export const textLimit = 200_000;
export const pinSchema = z.string().regex(/^\d{6,12}$/);
export const nameSchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .refine((v) => !/[\p{Cc}]/u.test(v));
export const loginSchema = z.object({
  pin: pinSchema,
  name: nameSchema,
  deviceType: z.enum(['desktop', 'mobile', 'tablet', 'unknown']).default('unknown'),
});
export const setupSchema = loginSchema.extend({ bootstrap: z.string().max(128).optional() });
export const itemFields = z.object({
  type: kind,
  title: z.string().max(256),
  content: z.string().max(textLimit),
  language: z.enum(languages),
  pinned: z.boolean(),
  favorite: z.boolean(),
  tags: z.array(uuid).max(40),
});
export const itemCreate = itemFields
  .partial()
  .extend({ uploads: z.array(uuid).max(20).default([]) })
  .superRefine((value, ctx) => {
    if (
      !value.content?.trim() &&
      !value.title?.trim() &&
      !value.uploads.length &&
      value.type !== 'note'
    ) {
      ctx.addIssue({ code: 'custom', message: 'EMPTY_ITEM' });
    }
  });
export const itemPatch = itemFields
  .omit({ type: true })
  .partial()
  .extend({ version: z.number().int().positive() });
const iso = z.iso.datetime();
export const feedQuery = z.object({
  q: z.string().trim().max(200).default(''),
  type: kind.optional(),
  device: uuid.optional(),
  tag: uuid.optional(),
  from: iso.optional(),
  to: iso.optional(),
  pinned: z.enum(['true', 'false']).optional(),
  favorite: z.enum(['true', 'false']).optional(),
  sort: z.enum(['asc', 'desc']).default('desc'),
  cursor: z.string().max(180).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
  visual: z.enum(['true']).optional(),
  hasFiles: z.enum(['true']).optional(),
});
export const tagInput = z.object({ name: nameSchema, color: z.string().regex(/^#[0-9a-f]{6}$/i) });
export const bulkInput = z.object({
  ids: z.array(uuid).min(1).max(100),
  action: z.enum(['delete', 'favorite', 'unfavorite', 'pin', 'unpin', 'tag']),
  tag: uuid.optional(),
});
export const settingsInput = z.object({
  name: nameSchema.optional(),
  date: z.enum(['short', 'medium', 'long']).optional(),
});
export type Kind = z.infer<typeof kind>;
export type Language = (typeof languages)[number];
export type Attachment = {
  id: string;
  originalName: string;
  size: number;
  sha256: string;
  mime: string;
  thumbnail: boolean;
  width: number | null;
  height: number | null;
};
export type Tag = { id: string; name: string; color: string; count: number };
export type Item = {
  id: string;
  type: Kind;
  title: string;
  content: string;
  language: Language;
  deviceId: string;
  sender: string;
  pinned: boolean;
  favorite: boolean;
  version: number;
  createdAt: string;
  updatedAt: string;
  attachments: Attachment[];
  tags: Tag[];
};
export type Device = {
  id: string;
  name: string;
  type: string;
  createdAt: string;
  lastSeenAt: string;
  revokedAt: string | null;
  online: boolean;
  sessions: number;
};
export type Session = {
  id: string;
  deviceId: string;
  name: string;
  expiresAt: string;
  lastSeenAt: string;
  current: boolean;
};
export type Identity = {
  deviceId: string;
  sessionId: string;
  name: string;
  expiresAt: string;
  csrf: string;
};
export type Feed = { items: Item[]; nextCursor: string | null };
export type Change = {
  event: string;
  id: string;
  actor: string;
  type?: Kind;
  sender?: string;
  title?: string;
};
export type Transfer = { id: string; name: string; size: number; mime: string };
