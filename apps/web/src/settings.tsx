import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowDownToLine,
  Copy,
  FolderArchive,
  Globe,
  HardDrive,
  Monitor,
  Plus,
  ShieldCheck,
  Smartphone,
  Tablet,
  Tag as TagIcon,
} from 'lucide-react';
import QRCode from 'qrcode';
import type { Device, Session, Tag } from '../../../packages/shared/src/contracts.js';
import { api, bytes, ticket, useIdentity } from './api.js';
import { date, ErrorText, Modal, useCopy } from './ui.js';
import type { Layout } from './feed.js';

export type Theme = 'light' | 'dark' | 'system';
export type Preferences = {
  theme: Theme;
  language: string;
  layout: Layout;
  notify: boolean;
  sound: boolean;
};
export type SettingsData = { name: string; date: 'short' | 'medium' | 'long' };
export type InstallEvent = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: string }>;
};
export const initialPreferences = (): Preferences => ({
  theme: (localStorage.getItem('ls-theme') ?? 'system') as Theme,
  language: localStorage.getItem('ls-language') ?? 'ru',
  layout: (localStorage.getItem('ls-layout') ?? 'list') as Layout,
  notify: localStorage.getItem('ls-notify') !== 'false',
  sound: localStorage.getItem('ls-sound') === 'true',
});
type Network = { urls: string[]; ips: string[]; secure: boolean; port: number; lanBound: boolean };
type Stats = {
  files: number;
  database: number;
  blobs: number;
  thumbnails: number;
  temp: number;
  free: number;
  saved: number;
  maxUpload: number;
  items: number;
  parallel: number;
};

export function Section({
  title,
  icon,
  children,
}: {
  title: string;
  icon?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="settings-card">
      <h2>
        {icon}
        {title}
      </h2>
      {children}
    </section>
  );
}
export function NetworkCard({ notify }: { notify: (value: string) => void }) {
  const { t } = useTranslation();
  const copy = useCopy(notify);
  const network = useQuery({ queryKey: ['network'], queryFn: () => api<Network>('/network/info') });
  const [picked, setPicked] = useState('');
  const [qr, setQr] = useState('');
  const [error, setError] = useState<unknown>();
  const address = picked || network.data?.urls[0] || '';
  useEffect(() => {
    if (!address) return;
    let active = true;
    void QRCode.toDataURL(address, { margin: 2, width: 220, errorCorrectionLevel: 'M' })
      .then((value) => {
        if (active) setQr(value);
      })
      .catch((error) => {
        if (active) setError(error);
      });
    return () => {
      active = false;
    };
  }, [address]);
  return (
    <Section title={t('network')} icon={<Globe size={19} />}>
      {network.isPending && <div className="small-skeleton" role="status" aria-label={t('loading')} />}
      <ErrorText error={network.error || error} />
      {network.data && (
        <>
          <p className="muted">
            {t(network.data.secure ? 'secureStatus' : 'insecureStatus')} · {network.data.port}
          </p>
          {!network.data.lanBound && <p className="muted">{t('noLan')}</p>}
          <label>
            {t('address')}
            <select value={address} onChange={(event) => setPicked(event.target.value)}>
              {network.data.urls.map((url) => (
                <option key={url}>{url}</option>
              ))}
            </select>
          </label>
          <div className="network-qr">
            {qr && <img src={qr} alt={t('qr')} />}
            <div>
              <p>{t('qrHint')}</p>
              <button className="secondary" onClick={() => void copy.copy(address)}>
                <Copy size={16} />
                {t('copy')}
              </button>
            </div>
          </div>
        </>
      )}
      {copy.dialog}
    </Section>
  );
}
export function DeviceList({ notify }: { notify: (value: string) => void }) {
  const { t, i18n } = useTranslation();
  const client = useQueryClient();
  const identity = useIdentity((state) => state.identity);
  const setIdentity = useIdentity((state) => state.set);
  const devices = useQuery({ queryKey: ['devices'], queryFn: () => api<Device[]>('/devices') });
  const sessions = useQuery({ queryKey: ['sessions'], queryFn: () => api<Session[]>('/auth/sessions') });
  const [edit, setEdit] = useState<Device | null>(null);
  const [name, setName] = useState('');
  const [error, setError] = useState<unknown>();
  const [confirm, setConfirm] = useState<{
    path: string;
    method: string;
    logout?: boolean;
    remove?: boolean;
  } | null>(null);
  const refresh = () => {
    void client.invalidateQueries({ queryKey: ['devices'] });
    void client.invalidateQueries({ queryKey: ['sessions'] });
  };
  const action = async (path: string, method: string, logout = false) => {
    setError(undefined);
    try {
      await api(path, { method });
      if (logout) setIdentity(null);
      else refresh();
      notify(t('saved'));
    } catch (error) {
      setError(error);
    }
  };
  return (
    <div className="settings-stack">
      <Section title={t('devices')} icon={<Monitor size={19} />}>
        {(devices.isPending || sessions.isPending) && (
          <div className="small-skeleton" role="status" aria-label={t('loading')} />
        )}
        <ErrorText error={error || devices.error || sessions.error} />
        {devices.data?.map((device) => {
          const Icon =
            device.type === 'tablet' ? Tablet : device.type === 'mobile' ? Smartphone : Monitor;
          return (
            <div key={device.id} className="setting-row">
              <span className="type-icon">
                <Icon size={18} />
              </span>
              <span>
                <strong>{device.name}</strong>
                <small>
                  {device.id === identity?.deviceId ? t('current') + ' · ' : ''}
                  {t(device.revokedAt ? 'revoked' : device.online ? 'online' : 'offline')} ·{' '}
                  {t('lastSeen', { date: date(device.lastSeenAt, i18n.language) })}
                </small>
              </span>
              <div className="button-row">
                <button
                  className="secondary"
                  onClick={() => {
                    setName(device.name);
                    setEdit(device);
                  }}
                >
                  {t('edit')}
                </button>
                {device.revokedAt ? (
                  <button
                    className="secondary danger-text"
                    onClick={() =>
                      setConfirm({ path: '/devices/' + device.id, method: 'DELETE', remove: true })
                    }
                  >
                    {t('remove')}
                  </button>
                ) : (
                  <button
                    className="secondary danger-text"
                    onClick={() =>
                      setConfirm({
                        path: '/devices/' + device.id + '/revoke',
                        method: 'POST',
                        logout: device.id === identity?.deviceId,
                      })
                    }
                  >
                    {t('revoke')}
                  </button>
                )}
              </div>
            </div>
          );
        })}
        <button className="secondary" onClick={() => void action('/auth/logout', 'POST', true)}>
          {t('logout')}
        </button>
      </Section>
      <Section title={t('sessions')} icon={<ShieldCheck size={19} />}>
        {sessions.data?.map((session) => (
          <div className="setting-row" key={session.id}>
            <span>
              <strong>{session.name}</strong>
              <small>
                {session.current ? t('current') + ' · ' : ''}
                {t('expires', { date: date(session.expiresAt, i18n.language) })}
              </small>
            </span>
            <button
              className="secondary danger-text"
              onClick={() =>
                setConfirm({
                  path: '/auth/sessions/' + session.id,
                  method: 'DELETE',
                  logout: session.current,
                })
              }
            >
              {t('revoke')}
            </button>
          </div>
        ))}
        <button
          className="secondary danger-text"
          onClick={() => setConfirm({ path: '/auth/revoke-all', method: 'POST', logout: true })}
        >
          {t('revokeAll')}
        </button>
      </Section>
      {edit && (
        <Modal title={t('deviceName')} close={() => setEdit(null)}>
          <form
            className="form"
            onSubmit={(event) => {
              event.preventDefault();
              setError(undefined);
              void api('/devices/' + edit.id, { method: 'PATCH', body: { name } })
                .then(() => {
                  setEdit(null);
                  refresh();
                })
                .catch(setError);
            }}
          >
            <label>
              {t('deviceName')}
              <input
                value={name}
                onChange={(event) => setName(event.target.value)}
                required
                maxLength={80}
              />
            </label>
            <ErrorText error={error} />
            <button className="primary">{t('save')}</button>
          </form>
        </Modal>
      )}
      {confirm && (
        <Modal
          title={t(confirm.remove ? 'remove' : 'revoke')}
          description={t(confirm.remove ? 'confirmDelete' : 'confirmRevoke')}
          close={() => setConfirm(null)}
        >
          <button
            className="danger"
            onClick={() => {
              const operation = confirm;
              setConfirm(null);
              void action(operation.path, operation.method, operation.logout);
            }}
          >
            {t('confirm')}
          </button>
        </Modal>
      )}
    </div>
  );
}
export function Tags({
  notify,
  onTag,
}: {
  notify: (value: string) => void;
  onTag: (id: string) => void;
}) {
  const { t } = useTranslation();
  const client = useQueryClient();
  const data = useQuery({ queryKey: ['tags'], queryFn: () => api<Tag[]>('/tags') });
  const [editing, setEditing] = useState<Tag | null | undefined>();
  const [name, setName] = useState('');
  const [color, setColor] = useState('#6757e8');
  const [search, setSearch] = useState('');
  const [removing, setRemoving] = useState<Tag | null>(null);
  const [error, setError] = useState<unknown>();
  const refresh = () => {
    void client.invalidateQueries({ queryKey: ['tags'] });
    void client.invalidateQueries({ queryKey: ['feed'] });
  };
  return (
    <Section title={t('tags')} icon={<TagIcon size={19} />}>
      <div className="button-row">
        <input
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          aria-label={t('tagSearch')}
          placeholder={t('tagSearch')}
        />
        <button
          className="primary"
          onClick={() => {
            setName('');
            setColor('#6757e8');
            setError(undefined);
            setEditing(null);
          }}
        >
          <Plus size={16} />
          {t('createTag')}
        </button>
      </div>
      {data.isPending && <div className="small-skeleton" role="status" aria-label={t('loading')} />}
      {data.data?.length === 0 && <p className="muted">{t('emptyTags')}</p>}
      <ErrorText error={data.error || (!editing && error)} />
      {data.data
        ?.filter((tag) => tag.name.toLowerCase().includes(search.toLowerCase()))
        .map((tag) => (
          <div key={tag.id} className="setting-row">
            <button className="chip tag-chip" onClick={() => onTag(tag.id)}>
              <i style={{ background: tag.color }} />
              {tag.name} <span>{tag.count}</span>
            </button>
            <div className="button-row">
              <button
                className="secondary"
                onClick={() => {
                  setError(undefined);
                  setName(tag.name);
                  setColor(tag.color);
                  setEditing(tag);
                }}
              >
                {t('edit')}
              </button>
              <button className="secondary danger-text" onClick={() => setRemoving(tag)}>
                {t('remove')}
              </button>
            </div>
          </div>
        ))}
      {editing !== undefined && (
        <Modal title={t(editing ? 'edit' : 'createTag')} close={() => setEditing(undefined)}>
          <form
            className="form"
            onSubmit={(event) => {
              event.preventDefault();
              setError(undefined);
              void api(editing ? '/tags/' + editing.id : '/tags', {
                method: editing ? 'PATCH' : 'POST',
                body: { name, color },
              })
                .then(() => {
                  setEditing(undefined);
                  refresh();
                  notify(t('saved'));
                })
                .catch(setError);
            }}
          >
            <label>
              {t('tagName')}
              <input
                value={name}
                onChange={(event) => setName(event.target.value)}
                maxLength={80}
                required
              />
            </label>
            <label>
              {t('tagColor')}
              <input type="color" value={color} onChange={(event) => setColor(event.target.value)} />
            </label>
            <ErrorText error={error} />
            <button className="primary">{t('save')}</button>
          </form>
        </Modal>
      )}
      {removing && (
        <Modal title={t('remove')} description={t('confirmTag')} close={() => setRemoving(null)}>
          <button
            className="danger"
            onClick={() => {
              setRemoving(null);
              void api('/tags/' + removing.id, { method: 'DELETE' })
                .then(refresh)
                .catch(setError);
            }}
          >
            {t('remove')}
          </button>
        </Modal>
      )}
    </Section>
  );
}

export default function Settings({
  prefs,
  setPrefs,
  settings,
  notify,
  install,
  worker,
}: {
  prefs: Preferences;
  setPrefs: (prefs: Preferences) => void;
  settings: SettingsData | undefined;
  notify: (value: string) => void;
  install: InstallEvent | null;
  worker: ServiceWorker | null;
}) {
  const { t } = useTranslation();
  const client = useQueryClient();
  const identity = useIdentity((state) => state.identity);
  const setIdentity = useIdentity((state) => state.set);
  const stats = useQuery({ queryKey: ['storage'], queryFn: () => api<Stats>('/storage/stats') });
  const diagnostics = useQuery({
    queryKey: ['diagnostics'],
    queryFn: () =>
      api<{ version: string; runtime: string; search: string; realtime: number; tls: boolean }>(
        '/diagnostics',
      ),
  });
  const [name, setName] = useState<string | undefined>();
  const [dateChoice, setDateChoice] = useState<SettingsData['date'] | undefined>();
  const [pin, setPin] = useState('');
  const [newPin, setNewPin] = useState('');
  const [backup, setBackup] = useState<File | null>(null);
  const [restore, setRestore] = useState(false);
  const [validated, setValidated] = useState(false);
  const [restorePin, setRestorePin] = useState('');
  const [error, setError] = useState<unknown>();
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(undefined);
    try {
      await fn();
    } catch (error) {
      setError(error);
    } finally {
      setBusy(false);
    }
  };
  const runBackup = (apply: boolean) =>
    run(async () => {
      if (!backup) return;
      const form = new FormData();
      form.set('archive', backup);
      if (apply) {
        form.set('pin', restorePin);
        form.set('confirm', 'RESTORE');
      }
      try {
        await api('/backup/' + (apply ? 'restore' : 'validate'), { method: 'POST', body: form });
        setValidated(true);
        setRestore(false);
        if (apply) {
          notify(t('restored'));
          setIdentity(null);
        } else notify(t('backupValid'));
      } catch (error) {
        if (apply) setRestore(false);
        throw error;
      }
    });
  return (
    <div className="settings-stack">
      <ErrorText error={error} />
      <Section title={t('general')}>
        <form
          className="filter-grid"
          onSubmit={(event) => {
            event.preventDefault();
            void run(async () => {
              await api('/settings', {
                method: 'PATCH',
                body: {
                  name: name ?? settings?.name ?? 'LocalShare',
                  date: dateChoice ?? settings?.date ?? 'medium',
                },
              });
              void client.invalidateQueries({ queryKey: ['settings'] });
              notify(t('saved'));
            });
          }}
        >
          <label>
            {t('name')}
            <input
              aria-label={t('name')}
              value={name ?? settings?.name ?? ''}
              onChange={(event) => setName(event.target.value)}
              required
              maxLength={80}
            />
          </label>
          <label>
            {t('dateFormat')}
            <select
              value={dateChoice ?? settings?.date ?? 'medium'}
              onChange={(event) => setDateChoice(event.target.value as SettingsData['date'])}
            >
              {['short', 'medium', 'long'].map((value) => (
                <option key={value} value={value}>
                  {t(value)}
                </option>
              ))}
            </select>
          </label>
          <button className="secondary" disabled={busy}>
            {t('save')}
          </button>
        </form>
        <div className="filter-grid preferences">
          <label>
            {t('theme')}
            <select
              value={prefs.theme}
              onChange={(event) => setPrefs({ ...prefs, theme: event.target.value as Theme })}
            >
              {['light', 'dark', 'system'].map((value) => (
                <option key={value} value={value}>
                  {t(value)}
                </option>
              ))}
            </select>
          </label>
          <label>
            {t('language')}
            <select
              value={prefs.language}
              onChange={(event) => setPrefs({ ...prefs, language: event.target.value })}
            >
              <option value="ru">{t('ru')}</option>
              <option value="en">{t('en')}</option>
            </select>
          </label>
          <label>
            {t('defaultView')}
            <select
              value={prefs.layout}
              onChange={(event) => setPrefs({ ...prefs, layout: event.target.value as Layout })}
            >
              {['list', 'cards', 'gallery'].map((value) => (
                <option key={value} value={value}>
                  {t(value)}
                </option>
              ))}
            </select>
          </label>
        </div>
      </Section>
      <Section title={t('security')} icon={<ShieldCheck size={19} />}>
        <p className="muted">
          {identity?.name} · {t(location.protocol === 'https:' ? 'secureStatus' : 'insecureStatus')}
        </p>
        <form
          className="filter-grid"
          onSubmit={(event) => {
            event.preventDefault();
            void run(async () => {
              await api('/auth/change-pin', { method: 'POST', body: { pin, newPin } });
              setPin('');
              setNewPin('');
              notify(t('saved'));
            });
          }}
        >
          <label>
            {t('oldPin')}
            <input
              type="password"
              autoComplete="current-password"
              inputMode="numeric"
              pattern="[0-9]{6,12}"
              required
              value={pin}
              onChange={(event) => setPin(event.target.value)}
            />
          </label>
          <label>
            {t('newPin')}
            <input
              type="password"
              autoComplete="new-password"
              inputMode="numeric"
              pattern="[0-9]{6,12}"
              required
              value={newPin}
              onChange={(event) => setNewPin(event.target.value)}
            />
          </label>
          <button className="secondary" disabled={busy}>
            {t('changePin')}
          </button>
        </form>
      </Section>
      <NetworkCard notify={notify} />
      <Section title={t('notifications')}>
        <label className="check">
          <input
            type="checkbox"
            checked={prefs.notify}
            onChange={(event) => setPrefs({ ...prefs, notify: event.target.checked })}
          />
          {t('notificationsEnabled')}
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={prefs.sound}
            onChange={(event) => {
              setPrefs({ ...prefs, sound: event.target.checked });
              if (event.target.checked) void chime();
            }}
          />
          {t('sound')}
        </label>
        {'Notification' in window && window.isSecureContext && (
          <button className="secondary" onClick={() => void Notification.requestPermission()}>
            {t('systemNotifications')}
          </button>
        )}
      </Section>
      <Section title={t('storage')} icon={<HardDrive size={19} />}>
        <ErrorText error={stats.error} />
        {stats.isPending && <div className="small-skeleton" role="status" aria-label={t('loading')} />}
        {stats.data && (
          <dl className="stats">
            {(['database', 'files', 'thumbnails', 'temp', 'free', 'maxUpload'] as const).map((key) => (
              <div key={key}>
                <dt>{t(key)}</dt>
                <dd>{bytes(stats.data[key])}</dd>
              </div>
            ))}
            <div>
              <dt>{t('blobs')}</dt>
              <dd>{stats.data.blobs}</dd>
            </div>
            <div>
              <dt>{t('itemsCount')}</dt>
              <dd>{stats.data.items}</dd>
            </div>
            <div>
              <dt>{t('dedup')}</dt>
              <dd>{bytes(stats.data.saved)}</dd>
            </div>
          </dl>
        )}
      </Section>
      <Section title={t('backup')} icon={<FolderArchive size={19} />}>
        <p className="muted">{t('backupHint')}</p>
        <div className="button-row">
          <button className="secondary" disabled={busy} onClick={() => void run(() => ticket())}>
            <ArrowDownToLine size={17} />
            {t('exportBackup')}
          </button>
        </div>
        <label>
          {t('selectBackup')}
          <input
            type="file"
            aria-label={t('selectBackup')}
            accept=".zip,application/zip"
            onChange={(event) => {
              setBackup(event.target.files?.[0] ?? null);
              setValidated(false);
            }}
          />
        </label>
        <div className="button-row">
          <button className="secondary" disabled={busy || !backup} onClick={() => void runBackup(false)}>
            {t('validateBackup')}
          </button>
          <button
            className="danger"
            disabled={busy || !validated}
            onClick={() => {
              setRestorePin('');
              setRestore(true);
            }}
          >
            {t('restoreBackup')}
          </button>
        </div>
        {validated && <p role="status">{t('backupValid')}</p>}
      </Section>
      <Section title={t('about')}>
        <p>LocalShare {diagnostics.data?.version ?? ''} · MIT</p>
        <a href="/manual.html" target="_blank" rel="noopener noreferrer">
          {t('docs')}
        </a>
        {install ? (
          <button className="secondary" onClick={() => void install.prompt()}>
            {t('install')}
          </button>
        ) : (
          <p className="muted">{t('installHelp')}</p>
        )}
        {worker && (
          <button className="secondary" onClick={() => worker.postMessage('ACTIVATE_UPDATE')}>
            {t('updateApp')}
          </button>
        )}
        <details>
          <summary>{t('diagnostics')}</summary>
          <ErrorText error={diagnostics.error} />
          {diagnostics.data && <pre>{JSON.stringify(diagnostics.data, null, 2)}</pre>}
        </details>
        <details>
          <summary>{t('shortcuts')}</summary>
          <dl className="keys">
            <div>
              <dt>
                <kbd>Ctrl / ⌘ K</kbd>
              </dt>
              <dd>{t('search')}</dd>
            </div>
            <div>
              <dt>
                <kbd>Ctrl / ⌘ Enter</kbd>
              </dt>
              <dd>{t('send')}</dd>
            </div>
            <div>
              <dt>
                <kbd>Alt N</kbd>
              </dt>
              <dd>{t('newItem')}</dd>
            </div>
            <div>
              <dt>
                <kbd>Esc</kbd>
              </dt>
              <dd>{t('close')}</dd>
            </div>
            <div>
              <dt>
                <kbd>Ctrl / ⌘ A</kbd>
              </dt>
              <dd>{t('selectLoaded')}</dd>
            </div>
            <div>
              <dt>
                <kbd>Delete</kbd>
              </dt>
              <dd>{t('remove')}</dd>
            </div>
          </dl>
        </details>
      </Section>
      {restore && (
        <Modal
          title={t('restoreBackup')}
          description={t('restoreHint')}
          close={() => {
            if (!busy) setRestore(false);
          }}
        >
          <form
            className="form"
            onSubmit={(event) => {
              event.preventDefault();
              void runBackup(true);
            }}
          >
            <label>
              {t('newPin')}
              <input
                value={restorePin}
                onChange={(event) => setRestorePin(event.target.value)}
                type="password"
                autoComplete="new-password"
                inputMode="numeric"
                pattern="[0-9]{6,12}"
                required
              />
            </label>
            <button className="danger" disabled={busy}>
              {t('confirm')}
            </button>
          </form>
        </Modal>
      )}
    </div>
  );
}

let audio: AudioContext | undefined;
export async function chime() {
  try {
    audio ??= new AudioContext();
    if (audio.state === 'suspended') await audio.resume();
    const tone = audio.createOscillator(),
      gain = audio.createGain();
    tone.frequency.value = 587;
    gain.gain.setValueAtTime(0.055, audio.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + 0.2);
    tone.connect(gain);
    gain.connect(audio.destination);
    tone.start();
    tone.stop(audio.currentTime + 0.22);
  } catch {
    return;
  }
}
