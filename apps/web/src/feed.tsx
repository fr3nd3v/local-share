import { lazy, Suspense, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import * as Menu from '@radix-ui/react-dropdown-menu';
import {
  Archive,
  ArrowDown,
  ArrowUpRight,
  Check,
  Copy,
  Ellipsis,
  FileText,
  Filter,
  GalleryHorizontal,
  Grid2X2,
  Inbox,
  List,
  Pin,
  Plus,
  Star,
  Tag as TagIcon,
  X,
} from 'lucide-react';
import { types, validLink } from '../../../packages/shared/src/content.js';
import type {
  Attachment,
  Device,
  Feed as Result,
  Item,
  Kind,
  Tag,
} from '../../../packages/shared/src/contracts.js';
import { api, asFailure, fileUrl, ticket } from './api.js';
import { date, dayKey, ErrorText, FileCard, icons, itemText, Modal, useCopy } from './ui.js';
import { NoteEditor } from './notes.js';

const Markdown = lazy(() => import('./markdown.js'));
const Code = lazy(() => import('./markdown.js').then((module) => ({ default: module.Code })));
export type Layout = 'list' | 'cards' | 'gallery';
export type View = 'feed' | 'favorites' | 'pinned' | 'notes' | 'files' | 'images' | 'links' | 'search';
export const layoutIcons = { list: List, cards: Grid2X2, gallery: GalleryHorizontal };
type FilterState = {
  device: string;
  tag: string;
  from: string;
  to: string;
  pinned: boolean;
  favorite: boolean;
};
const filtersEmpty: FilterState = {
  device: '',
  tag: '',
  from: '',
  to: '',
  pinned: false,
  favorite: false,
};
const viewType: Partial<Record<View, Kind>> = { notes: 'note', images: 'image', links: 'link' };

function searchText(value: string, query: string): ReactNode {
  if (!query || !value) return value;
  const needle = query.normalize('NFKC').toLowerCase(),
    parts = Array.from(value);
  let normalized = '';
  const spans: { start: number; end: number }[] = [];
  for (const [index, char] of parts.entries()) {
    const piece = char.normalize('NFKC').toLowerCase();
    normalized += piece;
    for (let i = 0; i < piece.length; i++) spans.push({ start: index, end: index + 1 });
  }
  const result: ReactNode[] = [];
  let offset = 0,
    original = 0,
    index = normalized.indexOf(needle);
  while (index !== -1) {
    const from = spans[index]?.start ?? 0,
      to = spans[index + needle.length - 1]?.end ?? from;
    result.push(
      parts.slice(original, from).join(''),
      <mark key={index}>{parts.slice(from, to).join('')}</mark>,
    );
    original = to;
    offset = index + needle.length;
    index = normalized.indexOf(needle, offset);
  }
  result.push(parts.slice(original).join(''));
  return result;
}
export function Feed({
  view,
  search,
  layout,
  setLayout,
  tagFilter,
  notify,
  onAdd,
  scroll,
  newCount,
  clearNew,
  online,
  dateStyle,
  focusNote,
}: {
  view: View;
  search: string;
  layout: Layout;
  setLayout: (layout: Layout) => void;
  tagFilter: string;
  notify: (message: string) => void;
  onAdd: () => void;
  scroll: React.RefObject<HTMLDivElement | null>;
  newCount: number;
  clearNew: () => void;
  online: boolean;
  dateStyle: 'short' | 'medium' | 'long';
  focusNote: number;
}) {
  const { t, i18n } = useTranslation();
  const client = useQueryClient();
  const tags = useQuery({ queryKey: ['tags'], queryFn: () => api<Tag[]>('/tags') });
  const devices = useQuery({ queryKey: ['devices'], queryFn: () => api<Device[]>('/devices') });
  const [q, setQ] = useState(search);
  const [type, setType] = useState<Kind | ''>('');
  const [filter, setFilter] = useState(filtersEmpty);
  const [showFilters, setShowFilters] = useState(false);
  const [sort, setSort] = useState<'asc' | 'desc'>('desc');
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [selecting, setSelecting] = useState(false);
  const [detail, setDetail] = useState<Item | null>(null);
  const [editing, setEditing] = useState<Item | null>(null);
  const [tagging, setTagging] = useState<Item | null>(null);
  const [lightbox, setLightbox] = useState<Attachment | null>(null);
  const [zoom, setZoom] = useState(false);
  const [confirm, setConfirm] = useState<string[] | null>(null);
  const [error, setError] = useState<unknown>();
  const [activeNote, setActiveNote] = useState<string | null>(null);
  const [noteFocus, setNoteFocus] = useState(focusNote);
  const copy = useCopy(notify);
  const actualType = viewType[view] ?? type;
  const gallery =
    layout === 'gallery' && view !== 'notes' && (!actualType || ['image', 'video'].includes(actualType));
  useEffect(() => {
    const timer = setTimeout(() => setQ(search.trim()), 260);
    return () => clearTimeout(timer);
  }, [search]);
  const params = useMemo(() => {
    const p = new URLSearchParams({ sort, limit: '25' });
    if (q) p.set('q', q);
    if (actualType) p.set('type', actualType);
    if (view === 'files') p.set('hasFiles', 'true');
    if (view === 'pinned' || filter.pinned) p.set('pinned', 'true');
    if (view === 'favorites' || filter.favorite) p.set('favorite', 'true');
    if (filter.device) p.set('device', filter.device);
    if (filter.tag || tagFilter) p.set('tag', tagFilter || filter.tag);
    if (filter.from) p.set('from', new Date(filter.from + 'T00:00:00').toISOString());
    if (filter.to) p.set('to', new Date(filter.to + 'T23:59:59.999').toISOString());
    if (gallery) p.set('visual', 'true');
    return p.toString();
  }, [sort, q, actualType, view, filter, tagFilter, gallery]);
  const result = useInfiniteQuery({
    queryKey: ['feed', view, params],
    initialPageParam: '',
    queryFn: ({ pageParam, signal }) =>
      api<Result>(
        (view === 'notes' ? '/notes' : q ? '/search' : '/items') +
          '?' +
          params +
          (pageParam ? '&cursor=' + encodeURIComponent(pageParam) : ''),
        { signal },
      ),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    staleTime: 10_000,
  });
  const rows = useMemo(
    () => [
      ...new Map(
        result.data?.pages.flatMap((page) => page.items).map((item) => [item.id, item]),
      ).values(),
    ],
    [result.data],
  );
  const photos = rows
    .flatMap((row) => row.attachments)
    .filter((file) => file.thumbnail || /^image\/(?:jpeg|png|gif|webp|avif)$/.test(file.mime));
  const invalidate = () => {
    void client.invalidateQueries({ queryKey: ['feed'] });
    void client.invalidateQueries({ queryKey: ['tags'] });
  };
  const patch = async (item: Item, fields: Record<string, unknown>) => {
    const updated = await api<Item>('/items/' + item.id, {
      method: 'PATCH',
      body: { ...fields, version: item.version },
    });
    invalidate();
    setDetail((old) => (old?.id === item.id ? updated : old));
    return updated;
  };
  const action = (operation: () => Promise<unknown>) => {
    setError(undefined);
    void operation().catch(setError);
  };
  const makeNote = async () => {
    const created = await api<Item>('/notes', { method: 'POST', body: { content: '' } });
    setActiveNote(created.id);
    invalidate();
  };
  const toggle = (id: string) =>
    setChosen((old) => {
      const selected = new Set(old);
      if (!selected.delete(id)) selected.add(id);
      return selected;
    });
  useEffect(() => {
    const handle = (event: KeyboardEvent) => {
      if (
        (event.target as HTMLElement | null)?.closest(
          'input,textarea,select,[contenteditable=true],[role=dialog]',
        )
      )
        return;
      if (selecting && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
        event.preventDefault();
        setChosen(new Set(rows.map((item) => item.id)));
      }
      if (selecting && event.key === 'Delete' && chosen.size) {
        event.preventDefault();
        setConfirm([...chosen]);
      }
    };
    window.addEventListener('keydown', handle);
    return () => window.removeEventListener('keydown', handle);
  }, [chosen, rows, selecting]);
  const bulk = async (actionName: string, ids = [...chosen], tag?: string) => {
    const succeeded = new Set<string>();
    for (let offset = 0; offset < ids.length; offset += 100) {
      const group = ids.slice(offset, offset + 100);
      const data = await api<{ id: string; ok: boolean }[]>('/items/bulk', {
        method: 'POST',
        body: { ids: group, action: actionName, tag },
      });
      for (const row of data) if (row.ok) succeeded.add(row.id);
    }
    if (actionName === 'delete') {
      setChosen((old) => new Set([...old].filter((id) => !succeeded.has(id))));
      if (detail && succeeded.has(detail.id)) setDetail(null);
      if (activeNote && succeeded.has(activeNote)) setActiveNote(null);
    }
    notify(t('partial', { ok: succeeded.size, failed: ids.length - succeeded.size }));
    invalidate();
  };
  useEffect(() => {
    if (focusNote !== noteFocus && view === 'notes') {
      setNoteFocus(focusNote);
      const note = document.querySelector<HTMLElement>('[data-note-new]');
      note?.focus();
    }
  }, [focusNote, noteFocus, view]);
  const noteQuery = useQuery({
    queryKey: ['feed', 'note', activeNote],
    queryFn: () => api<Item>('/notes/' + activeNote),
    enabled: Boolean(activeNote) && view === 'notes',
  });
  const selectedNote = noteQuery.data;
  const openPhoto = (file: Attachment) => {
    setZoom(false);
    setLightbox(file);
  };
  const stepPhoto = (direction: number) => {
    const index = photos.findIndex((file) => file.id === lightbox?.id);
    if (index !== -1 && photos.length)
      openPhoto(photos[(index + direction + photos.length) % photos.length]);
  };
  const operationMenu = (item: Item) => (
    <Menu.Root>
      <Menu.Trigger asChild>
        <button type="button" className="icon-btn" aria-label={t('more')}>
          <Ellipsis size={19} />
        </button>
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content className="menu" align="end" sideOffset={6}>
          {item.type === 'link' && validLink(item.content) && (
            <Menu.Item asChild>
              <a href={item.content} target="_blank" rel="noopener noreferrer">
                {t('open')}
              </a>
            </Menu.Item>
          )}
          <Menu.Item onSelect={() => void copy.copy(itemText(item))}>{t('copy')}</Menu.Item>
          {item.attachments.map((file) => (
            <Menu.Item key={file.id} asChild>
              <a href={fileUrl(file.id, 'download')}>
                {t('download')} {file.originalName}
              </a>
            </Menu.Item>
          ))}
          <Menu.Item
            onSelect={() => {
              if (item.type === 'note' && view === 'notes') setActiveNote(item.id);
              else setEditing(item);
            }}
          >
            {t('edit')}
          </Menu.Item>
          <Menu.Item onSelect={() => action(() => patch(item, { pinned: !item.pinned }))}>
            {t(item.pinned ? 'unpin' : 'pinItem')}
          </Menu.Item>
          <Menu.Item onSelect={() => action(() => patch(item, { favorite: !item.favorite }))}>
            {t(item.favorite ? 'unfavorite' : 'favorite')}
          </Menu.Item>
          <Menu.Item onSelect={() => setTagging(item)}>{t('tags')}</Menu.Item>
          <Menu.Item onSelect={() => setDetail(item)}>{t('details')}</Menu.Item>
          <Menu.Item className="danger-text" onSelect={() => setConfirm([item.id])}>
            {t('remove')}
          </Menu.Item>
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
  const content = (item: Item) => {
    if (item.type === 'link' && validLink(item.content))
      return (
        <a className="link-card" href={item.content} target="_blank" rel="noopener noreferrer">
          <span className="link-icon">
            <icons.link size={19} />
          </span>
          <span>
            <strong>{item.title || new URL(item.content).hostname}</strong>
            <small>{searchText(item.content, q)}</small>
          </span>
          <ArrowUpRight size={17} />
        </a>
      );
    if (item.type === 'code')
      return (
        <Suspense fallback={<div className="small-skeleton" />}>
          <Code value={item.content} language={item.language} />
        </Suspense>
      );
    if (item.type === 'note')
      return (
        <Suspense fallback={<div className="small-skeleton" />}>
          <Markdown content={item.content} />
        </Suspense>
      );
    return item.content && <p className="item-text">{searchText(item.content, q)}</p>;
  };
  const renderItem = (item: Item) => {
    const Icon = icons[item.type];
    return (
      <article
        className={'item ' + (chosen.has(item.id) ? 'chosen' : '')}
        data-testid="feed-item"
        key={item.id}
        onContextMenu={(event) => {
          if ((event.target as HTMLElement).closest('a,button,input,video,audio')) return;
          event.preventDefault();
          event.currentTarget
            .querySelector<HTMLButtonElement>('[aria-haspopup=menu]')
            ?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        }}
      >
        <div className="item-head">
          {selecting && (
            <input
              type="checkbox"
              checked={chosen.has(item.id)}
              onChange={() => toggle(item.id)}
              aria-label={t('select') + ' ' + itemText(item).slice(0, 40)}
            />
          )}
          <span className={'type-icon type-' + item.type}>
            <Icon size={17} />
          </span>
          <div className="item-identity">
            <strong>{item.sender}</strong>
            <small>
              <time dateTime={item.createdAt}>
                {new Intl.DateTimeFormat(i18n.language, { hour: '2-digit', minute: '2-digit' }).format(
                  new Date(item.createdAt),
                )}
              </time>{' '}
              <span>·</span> {t(item.type)}
            </small>
          </div>
          <div className="item-actions">
            {['text', 'link', 'code', 'note'].includes(item.type) && (
              <button
                type="button"
                className="icon-btn"
                aria-label={t('copy')}
                title={t('copy')}
                onClick={() => void copy.copy(itemText(item))}
              >
                <Copy size={16} />
              </button>
            )}
            <button
              type="button"
              className={'icon-btn ' + (item.pinned ? 'active' : '')}
              aria-label={t(item.pinned ? 'unpin' : 'pinItem')}
              title={t(item.pinned ? 'unpin' : 'pinItem')}
              onClick={() => action(() => patch(item, { pinned: !item.pinned }))}
            >
              <Pin size={16} />
            </button>
            <button
              type="button"
              className={'icon-btn ' + (item.favorite ? 'active' : '')}
              aria-label={t(item.favorite ? 'unfavorite' : 'favorite')}
              title={t(item.favorite ? 'unfavorite' : 'favorite')}
              onClick={() => action(() => patch(item, { favorite: !item.favorite }))}
            >
              <Star size={16} />
            </button>
            {operationMenu(item)}
          </div>
        </div>
        {!gallery && item.type !== 'link' && item.title && <h3>{searchText(item.title, q)}</h3>}
        {!gallery && content(item)}
        {(gallery
          ? item.attachments.filter(
              (file) => file.mime.startsWith('image/') || file.mime.startsWith('video/'),
            )
          : item.attachments
        ).map((file) => (
          <FileCard key={file.id} file={file} preview={() => openPhoto(file)} gallery={gallery} />
        ))}
        {!gallery && item.tags.length > 0 && (
          <div className="chips">
            {item.tags.map((tag) => (
              <button
                key={tag.id}
                className="chip tag-chip"
                onClick={() => setFilter((old) => ({ ...old, tag: old.tag === tag.id ? '' : tag.id }))}
              >
                <i style={{ background: tag.color }} />
                {searchText(tag.name, q)}
              </button>
            ))}
          </div>
        )}
      </article>
    );
  };
  const chosenAttachments = rows
    .filter((item) => chosen.has(item.id))
    .flatMap((item) => item.attachments.map((file) => file.id));
  const empty = (
    <div className="empty">
      <div className="empty-icon">{view === 'notes' ? <FileText size={31} /> : <Inbox size={32} />}</div>
      <h2>{t('emptyTitle')}</h2>
      <p>
        {t(
          q ||
            (actualType && view !== 'notes') ||
            filter.tag ||
            tagFilter ||
            view === 'pinned' ||
            view === 'favorites'
            ? 'emptySearch'
            : view === 'notes'
              ? 'emptyNotes'
              : 'emptyFeed',
        )}
      </p>
      {!q && view === 'feed' && !actualType && (
        <button className="primary" onClick={onAdd}>
          <Plus size={17} />
          {t('newItem')}
        </button>
      )}
    </div>
  );
  let previous = '';
  return (
    <>
      <div className="feed-controls">
        <div className="controls-line">
          <div className="chips types" aria-label={t('format')}>
            {(!viewType[view] && view !== 'search'
              ? gallery
                ? ['', 'image', 'video']
                : ['', ...types]
              : view === 'search'
                ? ['', ...types]
                : []
            ).map((value) => (
              <button
                type="button"
                className={'chip ' + (type === value ? 'selected' : '')}
                key={value}
                onClick={() => setType(value as Kind | '')}
                aria-pressed={type === value}
              >
                {t(value || 'all')}
              </button>
            ))}
            {view === 'notes' && (
              <button className="primary" data-note-new onClick={() => action(makeNote)}>
                <Plus size={16} />
                {t('newNote')}
              </button>
            )}
          </div>
          <div className="view-controls">
            <button
              className={'icon-btn bordered ' + (showFilters ? 'active' : '')}
              aria-label={t('filters')}
              title={t('filters')}
              onClick={() => setShowFilters(!showFilters)}
            >
              <Filter size={17} />
            </button>
            <button
              className="icon-btn bordered"
              aria-label={t(sort === 'desc' ? 'oldest' : 'newest')}
              title={t(sort === 'desc' ? 'oldest' : 'newest')}
              onClick={() => setSort(sort === 'desc' ? 'asc' : 'desc')}
            >
              <ArrowDown size={17} className={sort === 'asc' ? 'up' : ''} />
            </button>
            {view !== 'notes' && (
              <div className="segmented">
                {(Object.keys(layoutIcons) as Layout[]).map((mode) => {
                  const Icon = layoutIcons[mode];
                  return (
                    <button
                      key={mode}
                      className={'icon-btn ' + (layout === mode ? 'active' : '')}
                      aria-label={t(mode)}
                      title={t(mode)}
                      onClick={() => {
                        setLayout(mode);
                        if (mode === 'gallery') setType('');
                      }}
                    >
                      <Icon size={17} />
                    </button>
                  );
                })}
              </div>
            )}
            <button
              className={'icon-btn bordered ' + (selecting ? 'active' : '')}
              aria-label={t('select')}
              title={t('select')}
              onClick={() => {
                setSelecting(!selecting);
                setChosen(new Set());
              }}
            >
              <Check size={17} />
            </button>
          </div>
        </div>
        {gallery && <div className="muted filter-caption">{t('galleryFilter')}</div>}
        {showFilters && (
          <div className="filter-grid">
            <label>
              {t('byDevice')}
              <select
                value={filter.device}
                onChange={(event) => setFilter({ ...filter, device: event.target.value })}
              >
                <option value="">{t('allDevices')}</option>
                {devices.data?.map((device) => (
                  <option key={device.id} value={device.id}>
                    {device.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {t('tag')}
              <select
                value={filter.tag}
                onChange={(event) => setFilter({ ...filter, tag: event.target.value })}
              >
                <option value="">{t('all')}</option>
                {tags.data?.map((tag) => (
                  <option key={tag.id} value={tag.id}>
                    {tag.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {t('from')}
              <input
                type="date"
                value={filter.from}
                onChange={(event) => setFilter({ ...filter, from: event.target.value })}
              />
            </label>
            <label>
              {t('to')}
              <input
                type="date"
                value={filter.to}
                onChange={(event) => setFilter({ ...filter, to: event.target.value })}
              />
            </label>
            <label className="check">
              <input
                type="checkbox"
                checked={filter.pinned}
                onChange={(event) => setFilter({ ...filter, pinned: event.target.checked })}
              />
              {t('onlyPinned')}
            </label>
            <label className="check">
              <input
                type="checkbox"
                checked={filter.favorite}
                onChange={(event) => setFilter({ ...filter, favorite: event.target.checked })}
              />
              {t('onlyFavorite')}
            </label>
            <button className="secondary" onClick={() => setFilter(filtersEmpty)}>
              {t('reset')}
            </button>
          </div>
        )}
        {selecting && (
          <div className="bulk">
            <strong>{t('selected', { count: chosen.size })}</strong>
            <button
              className="secondary"
              onClick={() => setChosen(new Set(rows.map((item) => item.id)))}
            >
              {t('selectLoaded')}
            </button>
            <button className="secondary" onClick={() => setChosen(new Set())}>
              {t('clear')}
            </button>
            <select
              aria-label={t('favorite')}
              value=""
              disabled={!chosen.size}
              onChange={(event) => action(() => bulk(event.target.value))}
            >
              <option value="">{t('favorites')}</option>
              <option value="favorite">{t('favorite')}</option>
              <option value="unfavorite">{t('unfavorite')}</option>
            </select>
            <select
              aria-label={t('pinItem')}
              value=""
              disabled={!chosen.size}
              onChange={(event) => action(() => bulk(event.target.value))}
            >
              <option value="">{t('pinned')}</option>
              <option value="pin">{t('pinItem')}</option>
              <option value="unpin">{t('unpin')}</option>
            </select>
            <select
              aria-label={t('assignTag')}
              value=""
              disabled={!chosen.size}
              onChange={(event) => action(() => bulk('tag', [...chosen], event.target.value))}
            >
              <option value="">{t('assignTag')}</option>
              {tags.data?.map((tag) => (
                <option key={tag.id} value={tag.id}>
                  {tag.name}
                </option>
              ))}
            </select>
            <button
              className="secondary"
              disabled={!chosenAttachments.length}
              onClick={() => action(() => ticket(chosenAttachments))}
            >
              <Archive size={16} />
              {t('downloadZip')}
            </button>
            <button
              className="secondary danger-text"
              disabled={!chosen.size}
              onClick={() => setConfirm([...chosen])}
            >
              {t('remove')}
            </button>
          </div>
        )}
        <ErrorText error={error} />
      </div>
      <div className={'feed-body ' + (detail ? 'with-details' : '')}>
        <div className="feed-scroll" ref={scroll}>
          {newCount > 0 && (
            <button
              className="chip new-indicator"
              onClick={() => {
                scroll.current?.scrollTo({ top: 0, behavior: 'smooth' });
                clearNew();
              }}
            >
              {t('newEntries')} · {newCount}
            </button>
          )}
          {result.isPending ? (
            <div className="skeletons" role="status" aria-label={t('loading')}>
              <div />
              <div />
              <div />
            </div>
          ) : result.isError && !rows.length ? (
            <div className="empty">
              <ErrorText error={result.error} />
              <button className="secondary" onClick={() => void result.refetch()}>
                {t('retry')}
              </button>
            </div>
          ) : !rows.length && !(view === 'notes' && activeNote) ? (
            empty
          ) : view === 'notes' ? (
            <div className={'notes-split ' + (activeNote ? 'has-note' : '')}>
              <div className="notes-list">
                {rows.map((item) => (
                  <div key={item.id} className={'note-row ' + (activeNote === item.id ? 'active' : '')}>
                    {selecting && (
                      <input
                        type="checkbox"
                        checked={chosen.has(item.id)}
                        aria-label={t('select') + ' ' + item.title}
                        onChange={() => toggle(item.id)}
                      />
                    )}
                    <button className="note-open" onClick={() => setActiveNote(item.id)}>
                      <FileText size={18} />
                      <span>
                        <strong>{searchText(item.title || t('newNote'), q)}</strong>
                        <small>{searchText(item.content.slice(0, 66), q)}</small>
                      </span>
                    </button>
                    {operationMenu(item)}
                  </div>
                ))}
              </div>
              {activeNote && (
                <section className="note-space">
                  {selectedNote ? (
                    <NoteEditor
                      key={selectedNote.id}
                      note={selectedNote}
                      online={online}
                      close={() => setActiveNote(null)}
                      notify={notify}
                    />
                  ) : noteQuery.isError ? (
                    <ErrorText error={noteQuery.error} />
                  ) : (
                    <div role="status" className="skeletons">
                      <div />
                    </div>
                  )}
                </section>
              )}
            </div>
          ) : (
            <div className={'items ' + (gallery ? 'gallery' : layout)}>
              {rows.map((item) => {
                const day = dayKey(item.createdAt),
                  show = day !== previous;
                previous = day;
                return (
                  <FragmentItem
                    key={item.id}
                    group={
                      show
                        ? day === dayKey(new Date().toISOString())
                          ? t('today')
                          : date(item.createdAt, i18n.language, dateStyle)
                        : null
                    }
                  >
                    {renderItem(item)}
                  </FragmentItem>
                );
              })}
            </div>
          )}
          {result.hasNextPage && (
            <button
              className="secondary load-more"
              disabled={result.isFetchingNextPage}
              onClick={() => void result.fetchNextPage()}
            >
              {t(result.isFetchingNextPage ? 'loading' : 'loadMore')}
            </button>
          )}
        </div>
        {detail && (
          <aside className="details-panel">
            <div className="section-title">
              <h2>{t('details')}</h2>
              <button className="icon-btn" aria-label={t('close')} onClick={() => setDetail(null)}>
                <X size={18} />
              </button>
            </div>
            <dl>
              <dt>{t('sender')}</dt>
              <dd>{detail.sender}</dd>
              <dt>{t('created')}</dt>
              <dd>{date(detail.createdAt, i18n.language, dateStyle)}</dd>
              <dt>{t('updated')}</dt>
              <dd>{date(detail.updatedAt, i18n.language, dateStyle)}</dd>
              <dt>{t('tags')}</dt>
              <dd>{detail.tags.map((tag) => tag.name).join(', ') || '—'}</dd>
            </dl>
            {content(detail)}
            {detail.attachments.map((file) => (
              <FileCard key={file.id} file={file} preview={() => openPhoto(file)} />
            ))}
            <div className="button-row">
              <button className="secondary" onClick={() => void copy.copy(itemText(detail))}>
                <Copy size={16} />
                {t('copy')}
              </button>
              <button className="secondary" onClick={() => setEditing(detail)}>
                {t('edit')}
              </button>
            </div>
          </aside>
        )}
      </div>
      {lightbox && (
        <Modal title={lightbox.originalName} close={() => setLightbox(null)} wide>
          <div className={'lightbox ' + (zoom ? 'zoom' : '')}>
            <img src={fileUrl(lightbox.id, 'stream')} alt={lightbox.originalName} />
          </div>
          <div className="button-row">
            <button className="secondary" onClick={() => stepPhoto(-1)} disabled={photos.length < 2}>
              {t('previous')}
            </button>
            <button className="secondary" aria-pressed={zoom} onClick={() => setZoom(!zoom)}>
              {t('zoom')}
            </button>
            <button className="secondary" onClick={() => stepPhoto(1)} disabled={photos.length < 2}>
              {t('next')}
            </button>
            <a className="primary" href={fileUrl(lightbox.id, 'download')}>
              {t('download')}
            </a>
          </div>
        </Modal>
      )}
      {editing && (
        <EditDialog
          item={editing}
          close={() => setEditing(null)}
          save={(item, fields) => patch(item, fields)}
        />
      )}
      {tagging && (
        <TagDialog
          item={tagging}
          tags={tags.data ?? []}
          close={() => setTagging(null)}
          save={(item, ids) => patch(item, { tags: ids })}
        />
      )}
      {confirm && (
        <Modal title={t('remove')} description={t('confirmDelete')} close={() => setConfirm(null)}>
          <div className="button-row">
            <button className="secondary" onClick={() => setConfirm(null)}>
              {t('cancel')}
            </button>
            <button
              className="danger"
              onClick={() => {
                const ids = confirm;
                setConfirm(null);
                action(async () => {
                  if (ids.length !== 1) return bulk('delete', ids);
                  await api('/items/' + ids[0], { method: 'DELETE' });
                  if (detail?.id === ids[0]) setDetail(null);
                  if (activeNote === ids[0]) setActiveNote(null);
                  setChosen((old) => new Set([...old].filter((id) => id !== ids[0])));
                  invalidate();
                });
              }}
            >
              {t('remove')}
            </button>
          </div>
        </Modal>
      )}
      {copy.dialog}
    </>
  );
}
function FragmentItem({ group, children }: { group: string | null; children: ReactNode }) {
  return (
    <>
      {group && (
        <div className="date-divider">
          <span>{group}</span>
        </div>
      )}
      {children}
    </>
  );
}

function EditDialog({
  item,
  save,
  close,
}: {
  item: Item;
  save: (item: Item, fields: Record<string, unknown>) => Promise<unknown>;
  close: () => void;
}) {
  const { t } = useTranslation();
  const [base, setBase] = useState(item);
  const [title, setTitle] = useState(item.title);
  const [content, setContent] = useState(item.content);
  const [language, setLanguage] = useState(item.language);
  const [error, setError] = useState<unknown>();
  const [busy, setBusy] = useState(false);
  const latest =
    error && asFailure(error).data.code === 'VERSION_CONFLICT'
      ? (asFailure(error).data.detail as Item | undefined)
      : undefined;
  const submit = async (reference = base) => {
    setBusy(true);
    setError(undefined);
    try {
      await save(reference, { title, content, language });
      close();
    } catch (error) {
      setError(error);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title={t('edit')} close={close}>
      <form
        className="form"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <label>
          {t('title')}
          <input value={title} onChange={(event) => setTitle(event.target.value)} maxLength={256} />
        </label>
        <label>
          {t('content')}
          <textarea
            value={content}
            onChange={(event) => setContent(event.target.value)}
            rows={7}
            maxLength={200_000}
          />
        </label>
        {item.type === 'code' && (
          <label>
            {t('language')}
            <select
              value={language}
              onChange={(event) => setLanguage(event.target.value as Item['language'])}
            >
              {[
                'auto',
                'plaintext',
                'javascript',
                'typescript',
                'python',
                'xml',
                'css',
                'json',
                'yaml',
                'bash',
                'powershell',
                'sql',
              ].map((language) => (
                <option key={language}>{language}</option>
              ))}
            </select>
          </label>
        )}
        <ErrorText error={error} />
        {latest && (
          <div className="button-row">
            <button
              className="secondary"
              type="button"
              onClick={() => {
                setBase(latest);
                setTitle(latest.title);
                setContent(latest.content);
                setLanguage(latest.language);
                setError(undefined);
              }}
            >
              {t('useLatest')}
            </button>
            <button className="secondary" type="button" onClick={() => void submit(latest)}>
              {t('overwrite')}
            </button>
          </div>
        )}
        <button className="primary" disabled={busy || Boolean(latest)}>
          {t('save')}
        </button>
      </form>
    </Modal>
  );
}
function TagDialog({
  item,
  tags,
  close,
  save,
}: {
  item: Item;
  tags: Tag[];
  close: () => void;
  save: (item: Item, ids: string[]) => Promise<unknown>;
}) {
  const { t } = useTranslation();
  const [ids, setIds] = useState(item.tags.map((tag) => tag.id));
  const [search, setSearch] = useState('');
  const [error, setError] = useState<unknown>();
  const [busy, setBusy] = useState(false);
  return (
    <Modal title={t('assignTag')} close={close}>
      <form
        className="form"
        onSubmit={(event) => {
          event.preventDefault();
          setBusy(true);
          void save(item, ids)
            .then(close)
            .catch(setError)
            .finally(() => setBusy(false));
        }}
      >
        <input
          aria-label={t('tagSearch')}
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder={t('tagSearch')}
        />
        {tags.length ? (
          tags
            .filter((tag) => tag.name.toLowerCase().includes(search.toLowerCase()))
            .map((tag) => (
              <label key={tag.id} className="check">
                <input
                  type="checkbox"
                  checked={ids.includes(tag.id)}
                  onChange={() =>
                    setIds((old) =>
                      old.includes(tag.id) ? old.filter((id) => id !== tag.id) : [...old, tag.id],
                    )
                  }
                />
                <TagIcon size={16} color={tag.color} />
                {tag.name}
              </label>
            ))
        ) : (
          <p>{t('emptyTags')}</p>
        )}
        <ErrorText error={error} />
        <button className="primary" disabled={busy}>
          {t('save')}
        </button>
      </form>
    </Modal>
  );
}
