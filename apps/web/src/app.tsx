import {
  Component,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react';
import { useForm } from 'react-hook-form';
import { useTranslation } from 'react-i18next';
import { BrowserRouter, Link, NavLink, useLocation, useNavigate } from 'react-router-dom';
import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from '@tanstack/react-query';
import { io } from 'socket.io-client';
import {
  ArrowDownLeft,
  ArrowRight,
  ChevronDown,
  Ellipsis,
  FileText,
  Image,
  Inbox,
  Link2,
  LockKeyhole,
  Monitor,
  Pin,
  Plus,
  Search,
  Settings2,
  ShieldCheck,
  Smartphone,
  Star,
  StickyNote,
  Tag as TagIcon,
  X,
} from 'lucide-react';
import type { Change, Identity, Tag } from '../../../packages/shared/src/contracts.js';
import { api, asFailure, useIdentity } from './api.js';
import { Brand, ErrorText, Modal } from './ui.js';
import { Composer, type Shared } from './composer.js';
import { Feed, type View } from './feed.js';
import {
  chime,
  DeviceList,
  initialPreferences,
  NetworkCard,
  Tags,
  type InstallEvent,
  type Preferences,
  type SettingsData,
} from './settings.js';
import i18n from './i18n.js';
import Settings from './settings.js';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: (count, error) => asFailure(error).status === 0 && count < 1,
      refetchOnWindowFocus: true,
    },
  },
});
type ShellView = View | 'tags' | 'devices' | 'settings' | 'more';
const nav = [
  { id: 'feed', icon: Inbox, to: '/' },
  { id: 'favorites', icon: Star, to: '/favorites' },
  { id: 'pinned', icon: Pin, to: '/pinned' },
  { id: 'notes', icon: StickyNote, to: '/notes' },
  { id: 'files', icon: FileText, to: '/files' },
  { id: 'images', icon: Image, to: '/images' },
  { id: 'links', icon: Link2, to: '/links' },
  { id: 'tags', icon: TagIcon, to: '/tags' },
  { id: 'devices', icon: Monitor, to: '/devices' },
  { id: 'settings', icon: Settings2, to: '/settings' },
] as const;
const paths = new Set<ShellView>([...nav.map((item) => item.id), 'search', 'more']);
const isFeed = (view: ShellView): view is View =>
  !['tags', 'devices', 'settings', 'more'].includes(view);

class RenderBoundary extends Component<{ children: ReactNode }, { error: boolean }> {
  state = { error: false };
  static getDerivedStateFromError() {
    return { error: true };
  }
  render() {
    return this.state.error ? (
      <main className="centered">
        <p role="alert">{i18n.t('INTERNAL_ERROR')}</p>
        <button className="secondary" onClick={() => window.location.reload()}>
          {i18n.t('retry')}
        </button>
      </main>
    ) : (
      this.props.children
    );
  }
}
export function App() {
  return (
    <RenderBoundary>
      <QueryClientProvider client={queryClient}>
        <BrowserRouter>
          <Root />
        </BrowserRouter>
      </QueryClientProvider>
    </RenderBoundary>
  );
}
function Root() {
  const { t } = useTranslation();
  const [prefs, setPrefs] = useState(initialPreferences);
  const [install, setInstall] = useState<InstallEvent | null>(null);
  const [worker, setWorker] = useState<ServiceWorker | null>(null);
  const [toast, setToast] = useState('');
  const [initial, setInitial] = useState(true);
  const identity = useIdentity((state) => state.identity);
  const setIdentity = useIdentity((state) => state.set);
  const timeout = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const notify = useCallback((value: string) => {
    setToast(value);
    clearTimeout(timeout.current);
    timeout.current = setTimeout(() => setToast(''), 5300);
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void api<Identity>('/auth/session', { signal: controller.signal })
      .then(setIdentity)
      .catch((error) => {
        if (!controller.signal.aborted && asFailure(error).status !== 401) notify(t('NETWORK_ERROR'));
      })
      .finally(() => {
        if (!controller.signal.aborted) setInitial(false);
      });
    return () => {
      controller.abort();
      clearTimeout(timeout.current);
    };
  }, [notify, setIdentity, t]);
  useEffect(() => {
    const media = matchMedia('(prefers-color-scheme: dark)');
    const setTheme = () => {
      document.documentElement.dataset.theme =
        prefs.theme === 'system' ? (media.matches ? 'dark' : 'light') : prefs.theme;
    };
    setTheme();
    media.addEventListener('change', setTheme);
    localStorage.setItem('ls-theme', prefs.theme);
    localStorage.setItem('ls-language', prefs.language);
    localStorage.setItem('ls-layout', prefs.layout);
    localStorage.setItem('ls-notify', String(prefs.notify));
    localStorage.setItem('ls-sound', String(prefs.sound));
    if (i18n.language !== prefs.language) void i18n.changeLanguage(prefs.language);
    document.documentElement.lang = prefs.language;
    return () => media.removeEventListener('change', setTheme);
  }, [prefs]);
  useEffect(() => {
    const capture = (event: Event) => {
      event.preventDefault();
      setInstall(event as InstallEvent);
    };
    const installed = () => setInstall(null);
    window.addEventListener('beforeinstallprompt', capture);
    window.addEventListener('appinstalled', installed);
    let registration: ServiceWorkerRegistration | undefined;
    const update = () => {
      const waiting = registration?.waiting;
      if (waiting) setWorker(waiting);
    };
    const state = () => registration?.installing?.addEventListener('statechange', update);
    let previouslyControlled = Boolean(navigator.serviceWorker?.controller);
    const changed = () => {
      setWorker(null);
      if (previouslyControlled) location.reload();
      previouslyControlled = true;
    };
    if ('serviceWorker' in navigator && window.isSecureContext && import.meta.env.PROD) {
      navigator.serviceWorker.addEventListener('controllerchange', changed);
      void navigator.serviceWorker
        .register('/sw.js')
        .then((value) => {
          registration = value;
          registration.addEventListener('updatefound', state);
          update();
        })
        .catch(() => undefined);
    }
    return () => {
      window.removeEventListener('beforeinstallprompt', capture);
      window.removeEventListener('appinstalled', installed);
      navigator.serviceWorker?.removeEventListener('controllerchange', changed);
      registration?.removeEventListener('updatefound', state);
    };
  }, []);
  return (
    <>
      {initial ? (
        <main className="centered" role="status">
          <Brand />
          <p>{t('loading')}</p>
        </main>
      ) : identity ? (
        <Workspace
          key={identity.sessionId}
          identity={identity}
          prefs={prefs}
          setPrefs={setPrefs}
          notify={notify}
          install={install}
          worker={worker}
        />
      ) : (
        <Auth
          changeLanguage={() => setPrefs({ ...prefs, language: prefs.language === 'ru' ? 'en' : 'ru' })}
        />
      )}
      {toast && (
        <div className="toast" role="status">
          <span>{toast}</span>
          <button className="icon-btn" onClick={() => setToast('')} aria-label={t('close')}>
            <X size={15} />
          </button>
        </div>
      )}
    </>
  );
}
function Auth({ changeLanguage }: { changeLanguage: () => void }) {
  const { t } = useTranslation();
  const set = useIdentity((state) => state.set);
  const client = useQueryClient();
  const status = useQuery({
    queryKey: ['setup'],
    queryFn: () => api<{ initialized: boolean; local: boolean }>('/setup/status'),
  });
  const {
    register,
    handleSubmit,
    formState: { isSubmitting },
  } = useForm<{ name: string; pin: string; bootstrap: string }>({
    defaultValues: { name: '', pin: '', bootstrap: '' },
  });
  const [error, setError] = useState<unknown>();
  const setup = status.data?.initialized === false;
  const submit = handleSubmit(async (value) => {
    setError(undefined);
    try {
      const deviceType = matchMedia('(max-width: 760px)').matches ? 'mobile' : 'desktop';
      const identity = await api<Identity>(setup ? '/setup/initialize' : '/auth/login', {
        method: 'POST',
        body: { ...value, deviceType },
      });
      client.clear();
      set(identity);
    } catch (error) {
      setError(error);
      if (asFailure(error).data.code === 'SETUP_COMPLETE') void status.refetch();
    }
  });
  return (
    <main className="auth-page">
      <div className="auth-brand">
        <Brand />
        <span>
          <strong>LocalShare</strong>
          <small>{t('brandCaption')}</small>
        </span>
        <button className="secondary language-toggle" onClick={changeLanguage}>
          {t(i18n.language === 'ru' ? 'en' : 'ru')}
        </button>
      </div>
      <div className="auth-grid">
        <div className="auth-visual">
          <div className="visual-mark">
            <Monitor size={43} />
            <ArrowDownLeft size={25} />
            <Smartphone size={40} />
          </div>
          <h1>LocalShare</h1>
          <p>{t('emptyDescription')}</p>
          <span>
            <ShieldCheck size={17} />
            {t('private')}
          </span>
        </div>
        <section className="auth-card">
          <div className="auth-lock">
            <LockKeyhole size={23} />
          </div>
          {status.isPending ? (
            <div className="small-skeleton" role="status" aria-label={t('loading')} />
          ) : status.isError ? (
            <>
              <ErrorText error={status.error} />
              <button className="secondary" onClick={() => void status.refetch()}>
                {t('retry')}
              </button>
            </>
          ) : (
            <>
              <h2>{t(setup ? 'setup' : 'login')}</h2>
              <p>{t(setup ? 'setupIntro' : 'loginIntro')}</p>
              {new URLSearchParams(location.search).has('share') && (
                <p className="muted">{t('shareAuth')}</p>
              )}
              <form className="form auth-form" onSubmit={submit}>
                <label>
                  {t('deviceName')}
                  <input
                    {...register('name', { required: true })}
                    required
                    maxLength={80}
                    autoComplete="off"
                  />
                </label>
                <label>
                  {t('pin')}
                  <input
                    {...register('pin', { required: true })}
                    required
                    inputMode="numeric"
                    type="password"
                    pattern="[0-9]{6,12}"
                    autoComplete={setup ? 'new-password' : 'current-password'}
                    placeholder={t('pinHint')}
                  />
                </label>
                {setup && !status.data?.local && (
                  <label>
                    {t('bootstrap')}
                    <input
                      {...register('bootstrap', { required: true })}
                      required
                      maxLength={128}
                      type="password"
                      autoComplete="off"
                    />
                  </label>
                )}
                <ErrorText error={error} />
                <button className="primary" disabled={isSubmitting}>
                  {t(setup ? 'initialize' : 'enter')}
                  <ArrowRight size={17} />
                </button>
              </form>
            </>
          )}
        </section>
      </div>
    </main>
  );
}
function Workspace({
  identity,
  prefs,
  setPrefs,
  notify,
  install,
  worker,
}: {
  identity: Identity;
  prefs: Preferences;
  setPrefs: (prefs: Preferences) => void;
  notify: (value: string) => void;
  install: InstallEvent | null;
  worker: ServiceWorker | null;
}) {
  const { t } = useTranslation();
  const client = useQueryClient();
  const navTo = useNavigate();
  const location = useLocation();
  const requested = (location.pathname.slice(1).split('/')[0] || 'feed') as ShellView;
  const view = paths.has(requested) ? requested : 'feed';
  const [connection, setConnection] = useState<'connecting' | 'connected' | 'disconnected'>(
    'connecting',
  );
  const [search, setSearch] = useState('');
  const [focus, setFocus] = useState(0);
  const [focusNote, setFocusNote] = useState(0);
  const [mobileComposer, setMobileComposer] = useState(false);
  const [network, setNetwork] = useState(false);
  const [shared, setShared] = useState<Shared | null>(null);
  const [newCount, setNewCount] = useState(0);
  const searchInput = useRef<HTMLInputElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const positions = useRef<Record<string, number>>({});
  const seenShare = useRef('');
  const settings = useQuery({ queryKey: ['settings'], queryFn: () => api<SettingsData>('/settings') });
  const tags = useQuery({ queryKey: ['tags'], queryFn: () => api<Tag[]>('/tags') });
  const stats = useQuery({
    queryKey: ['storage'],
    queryFn: () => api<{ parallel: number }>('/storage/stats'),
  });
  const notices = useRef({ prefs, notify, t });
  useEffect(() => {
    notices.current = { prefs, notify, t };
  }, [prefs, notify, t]);
  const tagFilter = new URLSearchParams(location.search).get('tag') ?? '';
  const invalidation = useCallback(() => {
    for (const key of ['feed', 'devices', 'sessions', 'tags', 'settings', 'storage', 'diagnostics'])
      void client.invalidateQueries({ queryKey: [key] });
  }, [client]);
  useEffect(() => {
    const socket = io({
      transports: ['websocket'],
      reconnectionDelay: 600,
      reconnectionDelayMax: 5000,
      randomizationFactor: 0.6,
    });
    socket.on('connect', () => {
      setConnection('connected');
      invalidation();
    });
    socket.on('disconnect', () => setConnection('disconnected'));
    socket.on('connect_error', () => {
      setConnection('disconnected');
      void api('/auth/session').catch(() => undefined);
    });
    socket.on('revoked', () => {
      client.clear();
      useIdentity.getState().set(null);
    });
    socket.on('change', (change: Change) => {
      if (change.event.startsWith('device:')) {
        void client.invalidateQueries({ queryKey: ['devices'] });
        void client.invalidateQueries({ queryKey: ['sessions'] });
        return;
      }
      invalidation();
      if (change.actor === identity.deviceId || !['item:created', 'note:created'].includes(change.event))
        return;
      setNewCount((value) => value + 1);
      const { prefs, notify, t } = notices.current;
      if (!prefs.notify) return;
      const title = t('newFrom', {
        sender: change.sender || 'LocalShare',
        type: t(change.type || 'text'),
      });
      const message = [title, change.title].filter(Boolean).join(' — ');
      notify(message);
      if (prefs.sound) void chime();
      if (
        'Notification' in window &&
        Notification.permission === 'granted' &&
        document.visibilityState === 'hidden'
      ) {
        void navigator.serviceWorker
          ?.getRegistration()
          .then((registration) => registration?.showNotification(title, { body: change.title ?? '' }))
          .catch(() => undefined);
      }
    });
    const resume = () => {
      if (document.visibilityState === 'visible' && !socket.connected) socket.connect();
    };
    document.addEventListener('visibilitychange', resume);
    const verifySession = window.setInterval(() => {
      if (!socket.connected) void api('/auth/session').catch(() => undefined);
    }, 20_000);
    return () => {
      socket.removeAllListeners();
      socket.disconnect();
      document.removeEventListener('visibilitychange', resume);
      clearInterval(verifySession);
    };
  }, [client, identity.deviceId, invalidation]);
  const openCompose = useCallback(() => {
    const target = location.pathname;
    if (!['/', '/search', '/favorites', '/pinned', '/files', '/images', '/links'].includes(target))
      navTo('/');
    setMobileComposer(true);
    setFocus((value) => value + 1);
  }, [location.pathname, navTo]);
  useEffect(() => {
    const share = new URLSearchParams(location.search).get('share');
    if (!share || seenShare.current === share) return;
    seenShare.current = share;
    if (share === 'auth') {
      notify(t('shareAuth'));
      navTo('/', { replace: true });
      return;
    }
    void api<Shared>('/share/' + share, { method: 'POST' })
      .then((value) => {
        setShared(value);
        setMobileComposer(true);
        setFocus((value) => value + 1);
        navTo('/', { replace: true });
      })
      .catch(() => {
        notify(t('shareAuth'));
        navTo('/', { replace: true });
      });
  }, [location.search, navTo, notify, t]);
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        searchInput.current?.focus();
        return;
      }
      if ((event.target as HTMLElement | null)?.closest('[role=dialog]')) return;
      if (event.key === 'Escape') {
        setMobileComposer(false);
        searchInput.current?.blur();
      }
      if (
        event.altKey &&
        event.key.toLowerCase() === 'n' &&
        !(event.target as HTMLElement | null)?.closest('input,textarea,select')
      ) {
        event.preventDefault();
        if (view === 'notes') setFocusNote((value) => value + 1);
        else openCompose();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [view, openCompose]);
  useEffect(() => {
    const current = scroll.current,
      key = location.pathname + tagFilter;
    if (!current) return;
    let frame = 0;
    const restore = () => {
      current.scrollTop = positions.current[key] ?? 0;
    };
    frame = requestAnimationFrame(restore);
    const save = () => {
      positions.current[key] = current.scrollTop;
    };
    current.addEventListener('scroll', save);
    return () => {
      cancelAnimationFrame(frame);
      current.removeEventListener('scroll', save);
    };
  }, [location.pathname, tagFilter]);
  const submitSearch = (event: FormEvent) => {
    event.preventDefault();
    navTo('/search');
    searchInput.current?.focus();
  };
  const sidebarItem = (item: (typeof nav)[number]) => {
    const Icon = item.icon;
    return (
      <NavLink
        key={item.id}
        end={item.id === 'feed'}
        to={item.to}
        className={({ isActive }) => 'nav-link ' + (isActive ? 'active' : '')}
        onClick={() => {
          setSearch('');
          setMobileComposer(false);
        }}
      >
        <Icon size={18} />
        <span>{t(item.id)}</span>
        {item.id === 'feed' && newCount > 0 && <small>{newCount}</small>}
      </NavLink>
    );
  };
  const visualName = settings.data?.name ?? 'LocalShare';
  return (
    <div className="shell">
      <aside className="sidebar">
        <Link to="/" className="brand">
          <Brand />
          <span>
            <strong>{visualName}</strong>
            <small>{t('brandCaption')}</small>
          </span>
        </Link>
        <button className="primary new-button" onClick={openCompose}>
          <Plus size={19} />
          {t('newItem')}
        </button>
        <nav aria-label={t('workspace')}>
          <p>{t('workspace')}</p>
          {nav.slice(0, 4).map(sidebarItem)}
          <p>{t('library')}</p>
          {nav.slice(4, 8).map(sidebarItem)}
          {tags.data?.slice(0, 5).map((tag) => (
            <Link
              className={'nav-link small-tag ' + (tagFilter === tag.id ? 'active' : '')}
              to={'/?tag=' + tag.id}
              key={tag.id}
            >
              <i style={{ background: tag.color }} />
              <span>{tag.name}</span>
              <small>{tag.count}</small>
            </Link>
          ))}
          <p>{t('account')}</p>
          {nav.slice(8).map(sidebarItem)}
        </nav>
        <button className="network-status" onClick={() => setNetwork(true)}>
          <span className={'status-dot ' + connection} />
          <span>
            <strong>{t('localNetwork')}</strong>
            <small>{t(connection)}</small>
          </span>
          <ChevronDown size={16} />
        </button>
      </aside>
      <main className="workspace">
        <header className="topbar">
          <Link to="/" className="mobile-brand">
            <Brand />
            <strong>{visualName}</strong>
          </Link>
          <div className="breadcrumb">
            <span>{visualName}</span>
            <span>/</span>
            <strong>{t(view)}</strong>
          </div>
          <form className="searchbox" onSubmit={submitSearch}>
            <Search size={17} />
            <input
              ref={searchInput}
              type="search"
              aria-label={t('search')}
              placeholder={t('searchPlaceholder')}
              value={search}
              onChange={(event) => {
                setSearch(event.target.value);
                if (!isFeed(view)) navTo('/search');
              }}
            />
            <kbd>Ctrl K</kbd>
          </form>
          <button
            className="top-device"
            onClick={() => navTo('/devices')}
            aria-label={t('currentDevice')}
            title={identity.name}
          >
            <Monitor size={16} />
            <span>{identity.name}</span>
          </button>
          <button
            className="mobile-network icon-btn"
            aria-label={t('network')}
            onClick={() => setNetwork(true)}
          >
            <span className={'status-dot ' + connection} />
          </button>
        </header>
        <div className="workspace-inner">
          <div className="page-heading">
            <div>
              <h1>{t(view)}</h1>
              {view === 'feed' && <p>{t('emptyDescription')}</p>}
            </div>
            <button className="secondary connect" onClick={() => setNetwork(true)}>
              <Smartphone size={16} />
              {t('connectDevice')}
            </button>
          </div>
          {connection === 'disconnected' && (
            <div className="offline-banner" role="status">
              {t('disconnected')}
            </div>
          )}
          {isFeed(view) ? (
            <Feed
              key={view}
              view={view}
              search={search}
              layout={prefs.layout}
              setLayout={(layout) => setPrefs({ ...prefs, layout })}
              tagFilter={tagFilter}
              notify={notify}
              onAdd={openCompose}
              scroll={scroll}
              newCount={newCount}
              clearNew={() => setNewCount(0)}
              online={connection === 'connected'}
              dateStyle={settings.data?.date ?? 'medium'}
              focusNote={focusNote}
            />
          ) : (
            <div className="settings-scroll">
              {view === 'settings' ? (
                <Suspense fallback={<div className="small-skeleton" />}>
                  <Settings
                    prefs={prefs}
                    setPrefs={setPrefs}
                    settings={settings.data}
                    notify={notify}
                    install={install}
                    worker={worker}
                  />
                </Suspense>
              ) : view === 'devices' ? (
                <DeviceList notify={notify} />
              ) : view === 'tags' ? (
                <Tags notify={notify} onTag={(id) => navTo('/?tag=' + id)} />
              ) : (
                <nav className="more-list" aria-label={t('more')}>
                  {nav.filter((item) => !['feed', 'notes'].includes(item.id)).map(sidebarItem)}
                </nav>
              )}
            </div>
          )}
          <div
            className={
              'composer-area ' +
              (mobileComposer ? 'mobile-open ' : '') +
              (!isFeed(view) || view === 'notes' ? 'desktop-hidden' : '')
            }
          >
            <div className="mobile-compose-head">
              <strong>{t('newItem')}</strong>
              <button
                className="icon-btn"
                aria-label={t('close')}
                onClick={() => setMobileComposer(false)}
              >
                <X size={19} />
              </button>
            </div>
            <Composer
              focus={focus}
              shared={shared}
              parallel={stats.data?.parallel ?? 3}
              notify={notify}
              onSent={() => {
                setMobileComposer(false);
                if (view !== 'feed') navTo('/');
                scroll.current?.scrollTo({ top: 0 });
              }}
            />
          </div>
        </div>
      </main>
      <nav className="bottom-nav" aria-label={t('workspace')}>
        <NavLink to="/" end onClick={() => setSearch('')}>
          <Inbox size={20} />
          {t('feed')}
        </NavLink>
        <NavLink to="/search" onClick={() => setTimeout(() => searchInput.current?.focus(), 0)}>
          <Search size={20} />
          {t('search')}
        </NavLink>
        <button className="bottom-new" onClick={openCompose}>
          <span>
            <Plus size={22} />
          </span>
          {t('add')}
        </button>
        <NavLink to="/notes" onClick={() => setSearch('')}>
          <StickyNote size={20} />
          {t('notes')}
        </NavLink>
        <NavLink to="/more">
          <Ellipsis size={20} />
          {t('more')}
        </NavLink>
      </nav>
      {network && (
        <Modal title={t('connectDevice')} close={() => setNetwork(false)}>
          <NetworkCard notify={notify} />
        </Modal>
      )}
    </div>
  );
}
