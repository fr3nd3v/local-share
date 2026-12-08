import {
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import { useTranslation } from 'react-i18next';
import { Paperclip, Clipboard, Send, UploadCloud, X, RotateCcw } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { languages, validLink } from '../../../packages/shared/src/content.js';
import type { Item, Transfer, Language, Kind } from '../../../packages/shared/src/contracts.js';
import { api, asFailure, bytes, upload } from './api.js';
import { ErrorText } from './ui.js';

type Entry = {
  id: string;
  file?: File;
  name: string;
  size: number;
  preview?: string;
  percent: number;
  speed: number;
  eta: number;
  state: 'queued' | 'uploading' | 'ready' | 'error';
  error?: unknown;
  controller?: AbortController;
};
export type Shared = { text: string; uploads: Transfer[] };

export function Composer({
  focus,
  shared,
  parallel,
  onSent,
  notify,
}: {
  focus: number;
  shared: Shared | null;
  parallel: number;
  onSent: () => void;
  notify: (message: string) => void;
}) {
  const { t } = useTranslation();
  const query = useQueryClient();
  const [value, setValue] = useState('');
  const [title, setTitle] = useState('');
  const [format, setFormat] = useState<'auto' | 'text' | 'link' | 'code' | 'note'>('auto');
  const [language, setLanguage] = useState<Language>('auto');
  const [entries, setEntries] = useState<Entry[]>([]);
  const [drag, setDrag] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<unknown>();
  const input = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const mutation = useRef<{ payload: string; key: string } | undefined>(undefined);
  const pending = useRef(entries);
  const busy = useRef(false);
  const focusing = useRef(focus);
  const dragDepth = useRef(0);
  const received = useRef<Shared | null>(null);
  const update = (transform: (list: Entry[]) => Entry[]) => {
    pending.current = transform(pending.current);
    setEntries(pending.current);
  };
  useEffect(() => {
    if (focusing.current !== focus) {
      focusing.current = focus;
      input.current?.focus();
    }
  }, [focus]);
  useEffect(() => {
    if (!shared || shared === received.current) return;
    received.current = shared;
    setValue((old) => [old, shared.text].filter(Boolean).join('\n'));
    const additions = shared.uploads.map((file) => ({
      id: file.id,
      name: file.name,
      size: file.size,
      percent: 100,
      speed: 0,
      eta: 0,
      state: 'ready' as const,
    }));
    pending.current = [...pending.current, ...additions];
    setEntries(pending.current);
    input.current?.focus();
  }, [shared]);
  useEffect(
    () => () => {
      for (const entry of pending.current) {
        entry.controller?.abort();
        if (entry.preview) URL.revokeObjectURL(entry.preview);
      }
    },
    [],
  );
  useEffect(() => {
    const waiting = entries.filter((entry) => entry.state === 'queued');
    for (const entry of waiting.slice(
      0,
      Math.max(0, parallel - pending.current.filter((item) => item.state === 'uploading').length),
    )) {
      if (!entry.file || pending.current.find((item) => item.id === entry.id)?.state !== 'queued')
        continue;
      const controller = new AbortController();
      update((list) =>
        list.map((item) => (item.id === entry.id ? { ...item, state: 'uploading', controller } : item)),
      );
      void upload(entry.file, entry.id, controller.signal, (percent, speed, eta) => {
        update((list) =>
          list.map((item) => (item.id === entry.id ? { ...item, percent, speed, eta } : item)),
        );
      })
        .then(() =>
          update((list) =>
            list.map((item) =>
              item.id === entry.id
                ? { ...item, percent: 100, state: 'ready', controller: undefined }
                : item,
            ),
          ),
        )
        .catch((error) =>
          update((list) =>
            list.map((item) =>
              item.id === entry.id ? { ...item, state: 'error', error, controller: undefined } : item,
            ),
          ),
        );
    }
  }, [entries, parallel]);
  const add = (selected: File[]) => {
    if (busy.current) return;
    if (selected.length + pending.current.length > 20) notify(t('tooManyFiles'));
    const added = selected.slice(0, 20 - pending.current.length).map((file) => ({
      id: crypto.randomUUID?.() ?? uuidFallback(),
      file,
      name: file.name,
      size: file.size,
      preview: file.type.startsWith('image/') ? URL.createObjectURL(file) : undefined,
      percent: 0,
      speed: 0,
      eta: 0,
      state: 'queued' as const,
    }));
    update((list) => [...list, ...added]);
  };
  const cancel = (entry: Entry) => {
    entry.controller?.abort();
    if (entry.preview) URL.revokeObjectURL(entry.preview);
    update((list) => list.filter((item) => item.id !== entry.id));
    if (entry.state !== 'queued')
      void api('/files/uploads/' + entry.id, { method: 'DELETE' }).catch((error) => {
        if (entry.state === 'ready') setError(error);
      });
  };
  const onPaste = (event: ClipboardEvent) => {
    const files = [...event.clipboardData.files];
    if (files.length) {
      event.preventDefault();
      add(files);
    }
  };
  const manualPaste = async () => {
    try {
      if (!navigator.clipboard || !window.isSecureContext) throw new Error(t('clipboardUnavailable'));
      const text = await navigator.clipboard.readText();
      if (text) setValue((old) => old + text);
      else notify(t('clipboardUnavailable'));
      input.current?.focus();
    } catch {
      notify(t('clipboardUnavailable'));
      input.current?.focus();
    }
  };
  const drop = (event: DragEvent) => {
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    dragDepth.current = 0;
    setDrag(false);
    add([...event.dataTransfer.files]);
  };
  const send = async (event?: FormEvent) => {
    event?.preventDefault();
    if (busy.current || pending.current.some((entry) => entry.state !== 'ready')) return;
    if (!value.trim() && !title.trim() && !pending.current.length) {
      notify(t('emptyItem'));
      return;
    }
    busy.current = true;
    setSending(true);
    setError(undefined);
    try {
      const type: Kind | undefined =
        format === 'auto'
          ? pending.current.length
            ? undefined
            : validLink(value.trim())
              ? 'link'
              : 'text'
          : format;
      const body = {
        content: value,
        title,
        type,
        language,
        uploads: pending.current.map((entry) => entry.id),
      };
      const payload = JSON.stringify(body);
      if (mutation.current?.payload !== payload)
        mutation.current = { payload, key: crypto.randomUUID?.() ?? uuidFallback() };
      await api<Item>(format === 'note' ? '/notes' : '/items', {
        method: 'POST',
        body,
        key: mutation.current.key,
      });
      for (const entry of pending.current) if (entry.preview) URL.revokeObjectURL(entry.preview);
      update(() => []);
      setValue('');
      setTitle('');
      setFormat('auto');
      setLanguage('auto');
      mutation.current = undefined;
      void query.invalidateQueries({ queryKey: ['feed'] });
      onSent();
    } catch (error) {
      setError(error);
      if (asFailure(error).data.code === 'UPLOAD_NOT_FOUND') {
        update((list) => list.map((entry) => ({ ...entry, state: 'error', error })));
      }
    } finally {
      busy.current = false;
      setSending(false);
    }
  };
  const keyboard = (event: KeyboardEvent) => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault();
      void send();
    }
  };
  return (
    <form
      className={'composer ' + (drag ? 'drag' : '')}
      onSubmit={send}
      onKeyDown={keyboard}
      onPaste={onPaste}
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes('Files')) event.preventDefault();
      }}
      onDragEnter={(event) => {
        if (event.dataTransfer.types.includes('Files')) {
          event.preventDefault();
          dragDepth.current++;
          setDrag(true);
        }
      }}
      onDragLeave={() => {
        dragDepth.current--;
        if (dragDepth.current <= 0) setDrag(false);
      }}
      onDrop={drop}
      aria-label={t('newItem')}
    >
      {drag && (
        <div className="drop-layer">
          <UploadCloud size={26} />
          {t('drop')}
        </div>
      )}
      {(format === 'link' || format === 'note' || format === 'code') && (
        <input
          className="composer-title"
          placeholder={t('titleOptional')}
          aria-label={t('title')}
          maxLength={256}
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          disabled={sending}
        />
      )}
      <textarea
        ref={input}
        value={value}
        onChange={(event) => setValue(event.target.value)}
        aria-label={t('content')}
        placeholder={t('textPlaceholder')}
        rows={2}
        maxLength={200_000}
        disabled={sending}
      />
      <input
        type="file"
        multiple
        ref={fileInput}
        hidden
        aria-label={t('attach')}
        onChange={(event) => {
          add([...(event.target.files ?? [])]);
          event.target.value = '';
        }}
      />
      {entries.length > 0 && (
        <div className="transfers">
          {entries.map((entry) => (
            <div key={entry.id} className="transfer">
              {entry.preview && <img src={entry.preview} alt="" />}
              <div>
                <strong>{entry.name}</strong>
                <small>
                  {bytes(entry.size)}
                  {entry.state === 'uploading' &&
                    ' · ' +
                      bytes(entry.speed) +
                      '/s · ' +
                      t('eta', { time: Math.ceil(entry.eta) + 's' })}
                </small>
                {(entry.state === 'queued' || entry.state === 'uploading') && (
                  <progress value={entry.percent} max={100} aria-label={t('transferring')} />
                )}
                <ErrorText error={entry.error} />
              </div>
              {entry.state === 'error' && entry.file && (
                <button
                  className="icon-btn"
                  type="button"
                  aria-label={t('retry')}
                  onClick={() =>
                    update((list) =>
                      list.map((item) =>
                        item.id === entry.id
                          ? {
                              ...item,
                              id: crypto.randomUUID?.() ?? uuidFallback(),
                              state: 'queued',
                              error: undefined,
                            }
                          : item,
                      ),
                    )
                  }
                >
                  <RotateCcw size={15} />
                </button>
              )}
              <button
                className="icon-btn"
                type="button"
                aria-label={t('removeFile') + ' ' + entry.name}
                onClick={() => cancel(entry)}
                disabled={sending}
              >
                <X size={16} />
              </button>
            </div>
          ))}
        </div>
      )}
      <ErrorText error={error} />
      <div className="composer-bar">
        <button
          type="button"
          className="icon-btn"
          aria-label={t('attach')}
          title={t('attach')}
          onClick={() => fileInput.current?.click()}
          disabled={sending}
        >
          <Paperclip size={18} />
        </button>
        <button
          type="button"
          className="icon-btn"
          aria-label={t('paste')}
          title={t('paste')}
          onClick={manualPaste}
          disabled={sending}
        >
          <Clipboard size={17} />
        </button>
        <select
          aria-label={t('format')}
          className="format-select"
          value={format}
          onChange={(event) => setFormat(event.target.value as typeof format)}
          disabled={sending}
        >
          {(['auto', 'text', 'link', 'code', 'note'] as const).map((value) => (
            <option key={value} value={value}>
              {t(value)}
            </option>
          ))}
        </select>
        {format === 'code' && (
          <select
            aria-label={t('language')}
            value={language}
            onChange={(event) => setLanguage(event.target.value as Language)}
            disabled={sending}
          >
            {languages.map((value) => (
              <option key={value} value={value}>
                {value === 'auto' ? t('auto') : value}
              </option>
            ))}
          </select>
        )}
        <span className="compose-shortcut">{t('composeHint')}</span>
        <button
          type="submit"
          className="primary"
          disabled={sending || entries.some((entry) => entry.state !== 'ready')}
        >
          <Send size={16} />
          {t('send')}
        </button>
      </div>
    </form>
  );
}
export function uuidFallback() {
  const data = crypto.getRandomValues(new Uint8Array(16));
  data[6] = (data[6] & 15) | 64;
  data[8] = (data[8] & 63) | 128;
  const hex = [...data].map((value) => value.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join(
    '-',
  );
}
