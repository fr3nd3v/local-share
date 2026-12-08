import { create } from 'zustand';
import type { Identity, Transfer } from '../../../packages/shared/src/contracts.js';
import i18n from './i18n.js';

export const prefix = '/api/v1';
export const useIdentity = create<{
  identity: Identity | null;
  set: (identity: Identity | null) => void;
}>((set) => ({ identity: null, set: (identity) => set({ identity }) }));
type Failure = { code: string; detail?: unknown; requestId?: string };
export class ApiFailure extends Error {
  constructor(
    readonly status: number,
    readonly data: Failure,
  ) {
    super(data.code);
  }
}
export const asFailure = (error: unknown) =>
  error instanceof ApiFailure ? error : new ApiFailure(0, { code: 'NETWORK_ERROR' });
export const readableError = (error: unknown) => {
  const { code, requestId } = asFailure(error).data;
  return (
    i18n.t(code, { defaultValue: i18n.t('INTERNAL_ERROR') }) +
    (requestId ? ' · ' + i18n.t('request', { id: requestId }) : '')
  );
};
type ApiOptions = { method?: string; body?: unknown; signal?: AbortSignal; key?: string };
export async function api<T>(
  path: string,
  { method = 'GET', body, signal, key }: ApiOptions = {},
): Promise<T> {
  const identity = useIdentity.getState().identity;
  const headers = new Headers();
  if (identity && method !== 'GET') headers.set('x-csrf-token', identity.csrf);
  if (key) headers.set('Idempotency-Key', key);
  if (body !== undefined && !(body instanceof FormData)) headers.set('Content-Type', 'application/json');
  let response: Response;
  try {
    response = await fetch(prefix + path, {
      method,
      headers,
      signal,
      credentials: 'same-origin',
      body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ApiFailure(0, { code: 'NETWORK_ERROR' });
  }
  if (!response.ok) {
    const data = await response.json().catch(() => ({ error: { code: 'INTERNAL_ERROR' } }));
    if (response.status === 401 && data.error?.code === 'UNAUTHORIZED') useIdentity.getState().set(null);
    throw new ApiFailure(response.status, data.error ?? { code: 'INTERNAL_ERROR' });
  }
  return response.status === 204 ? (undefined as T) : response.json();
}
export const fileUrl = (id: string, mode: 'stream' | 'download' | 'thumbnail') =>
  prefix + '/files/' + id + '/' + mode;
export async function ticket(ids?: string[]) {
  const { url } = await api<{ url: string }>('/downloads', { method: 'POST', body: { ids } });
  const link = document.createElement('a');
  link.href = url;
  link.download = '';
  link.click();
}
export function localDownload(content: string, name: string) {
  const url = URL.createObjectURL(new Blob([content], { type: 'text/markdown;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
export function upload(
  file: File,
  id: string,
  signal: AbortSignal,
  progress: (percent: number, speed: number, remaining: number) => void,
) {
  return new Promise<Transfer>((resolve, reject) => {
    if (signal.aborted) {
      reject(new ApiFailure(0, { code: 'UPLOAD_CANCELLED' }));
      return;
    }
    const xhr = new XMLHttpRequest(),
      start = performance.now();
    const abort = () => xhr.abort();
    signal.addEventListener('abort', abort, { once: true });
    xhr.open('POST', prefix + '/files/upload');
    xhr.setRequestHeader('x-csrf-token', useIdentity.getState().identity?.csrf ?? '');
    xhr.setRequestHeader('x-upload-id', id);
    xhr.upload.onprogress = (event) => {
      if (!event.lengthComputable) return;
      const elapsed = Math.max(0.1, (performance.now() - start) / 1000);
      const speed = event.loaded / elapsed;
      progress(
        Math.floor((event.loaded / event.total) * 100),
        speed,
        (event.total - event.loaded) / speed,
      );
    };
    xhr.onload = () => {
      try {
        const response = JSON.parse(xhr.responseText);
        if (xhr.status < 300) resolve(response);
        else reject(new ApiFailure(xhr.status, response.error ?? { code: 'INTERNAL_ERROR' }));
      } catch {
        reject(new ApiFailure(0, { code: 'NETWORK_ERROR' }));
      }
    };
    xhr.onerror = () => reject(new ApiFailure(0, { code: 'NETWORK_ERROR' }));
    xhr.onabort = () => reject(new ApiFailure(0, { code: 'UPLOAD_CANCELLED' }));
    xhr.onloadend = () => signal.removeEventListener('abort', abort);
    const form = new FormData();
    form.set('file', file);
    xhr.send(form);
  });
}
export function bytes(value: number) {
  const formatter = new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 1 });
  const units = i18n.language === 'ru' ? ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ'] : ['B', 'KB', 'MB', 'GB', 'TB'];
  const power = Math.max(
    0,
    Math.min(units.length - 1, Math.floor(Math.log(Math.max(1, value)) / Math.log(1024))),
  );
  return formatter.format(value / 1024 ** power) + ' ' + units[power];
}
