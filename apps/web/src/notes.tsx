import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import { ArrowDownToLine, Copy, X } from 'lucide-react';
import type { Item } from '../../../packages/shared/src/contracts.js';
import { api, asFailure, localDownload } from './api.js';
import { ErrorText, useCopy } from './ui.js';
const Markdown = lazy(() => import('./markdown.js'));

export function NoteEditor({
  note,
  online,
  close,
  notify,
}: {
  note: Item;
  online: boolean;
  close: () => void;
  notify: (message: string) => void;
}) {
  const { t } = useTranslation();
  const client = useQueryClient();
  const [base, setBase] = useState(note);
  const [title, setTitle] = useState(note.title);
  const [content, setContent] = useState(note.content);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const [remote, setRemote] = useState<Item | null>(null);
  const [preview, setPreview] = useState(false);
  const copy = useCopy(notify);
  const inFlight = useRef(false);
  const ownVersion = useRef(note.version);
  const dirty = title !== base.title || content !== base.content;
  const newest =
    remote ??
    (error && asFailure(error).data.code === 'VERSION_CONFLICT'
      ? (asFailure(error).data.detail as Item)
      : null);
  useEffect(() => {
    if (note.version <= ownVersion.current) return;
    if (dirty || inFlight.current) {
      setRemote(note);
      return;
    }
    ownVersion.current = note.version;
    setBase(note);
    setTitle(note.title);
    setContent(note.content);
    setRemote(null);
  }, [note, dirty]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);
  useEffect(() => {
    if (!dirty || !online || busy || error || newest) return;
    const timer = setTimeout(() => {
      void persist(base.version);
    }, 650);
    return () => clearTimeout(timer);
    // Persist uses the draft from this render; a later render cancels this timer.
  }, [title, content, dirty, online, busy, error, newest, base.version]);
  async function persist(version: number) {
    if (inFlight.current || !online) return;
    inFlight.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const updated = await api<Item>('/notes/' + note.id, {
        method: 'PATCH',
        body: { title, content, version },
      });
      ownVersion.current = updated.version;
      setBase(updated);
      setRemote(null);
      client.setQueryData(['feed', 'note', note.id], updated);
      void client.invalidateQueries({ queryKey: ['feed'] });
    } catch (error) {
      setError(error);
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }
  const status = newest
    ? 'conflict'
    : error
      ? 'error'
      : !online || (dirty && !busy)
        ? 'unsaved'
        : busy
          ? 'saving'
          : 'saved';
  return (
    <div className="note-editor">
      <div className="note-top">
        <span className={'note-status ' + status} role="status">
          {t(status)}
        </span>
        <button className="icon-btn" aria-label={t('copy')} onClick={() => void copy.copy(content)}>
          <Copy size={17} />
        </button>
        <button
          className="icon-btn"
          aria-label={t('exportMd')}
          onClick={() => localDownload(content, (title || 'note') + '.md')}
        >
          <ArrowDownToLine size={17} />
        </button>
        <button
          className="icon-btn"
          aria-label={t('close')}
          onClick={() => {
            if (!dirty || window.confirm(t('unsaved'))) close();
          }}
        >
          <X size={18} />
        </button>
      </div>
      <input
        className="note-title"
        aria-label={t('title')}
        placeholder={t('newNote')}
        value={title}
        maxLength={256}
        onChange={(event) => setTitle(event.target.value)}
      />
      <div className="segmented note-tabs">
        <button className={'secondary ' + (!preview ? 'active' : '')} onClick={() => setPreview(false)}>
          {t('editor')}
        </button>
        <button className={'secondary ' + (preview ? 'active' : '')} onClick={() => setPreview(true)}>
          {t('preview')}
        </button>
      </div>
      <div className={'note-columns ' + (preview ? 'show-preview' : '')}>
        <textarea
          aria-label={t('content')}
          placeholder="Markdown"
          value={content}
          maxLength={200_000}
          onChange={(event) => setContent(event.target.value)}
        />
        <div className="note-preview">
          <Suspense fallback={<div className="small-skeleton" />}>
            <Markdown content={content} />
          </Suspense>
        </div>
      </div>
      <ErrorText error={error} />
      {newest && (
        <div className="button-row">
          <button
            className="secondary"
            onClick={() => {
              ownVersion.current = newest.version;
              setBase(newest);
              setTitle(newest.title);
              setContent(newest.content);
              setRemote(null);
              setError(undefined);
            }}
          >
            {t('useLatest')}
          </button>
          <button
            className="primary"
            onClick={() => void persist(newest.version)}
            disabled={!online || busy}
          >
            {t('overwrite')}
          </button>
        </div>
      )}
      {Boolean(error) && !newest && (
        <button
          className="secondary"
          onClick={() => void persist(base.version)}
          disabled={!online || busy}
        >
          {t('retry')}
        </button>
      )}
      {copy.dialog}
    </div>
  );
}
