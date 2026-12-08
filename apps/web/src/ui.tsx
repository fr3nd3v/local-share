import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import * as Dialog from '@radix-ui/react-dialog';
import {
  ArrowDownToLine,
  ArrowLeftRight,
  AudioLines,
  Braces,
  FileText,
  Image as ImageIcon,
  Link2,
  StickyNote,
  Type,
  Video,
  X,
} from 'lucide-react';
import type { Attachment, Item } from '../../../packages/shared/src/contracts.js';
import { bytes, fileUrl, readableError } from './api.js';

export const icons = {
  text: Type,
  link: Link2,
  file: FileText,
  image: ImageIcon,
  video: Video,
  audio: AudioLines,
  code: Braces,
  note: StickyNote,
};
export function Brand() {
  return (
    <span className="brand-icon" aria-hidden="true">
      <ArrowLeftRight size={21} />
    </span>
  );
}
export function Modal({
  title,
  description,
  close,
  children,
  wide = false,
}: {
  title: string;
  description?: string;
  close: () => void;
  children: ReactNode;
  wide?: boolean;
}) {
  const { t } = useTranslation();
  const descriptionId = useId();
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="overlay" />
        <Dialog.Content
          className={'modal ' + (wide ? 'wide' : '')}
          aria-describedby={description ? descriptionId : undefined}
        >
          <div className="modal-head">
            <Dialog.Title>{title}</Dialog.Title>
            <Dialog.Close className="icon-btn" aria-label={t('close')}>
              <X size={20} />
            </Dialog.Close>
          </div>
          {description && <Dialog.Description id={descriptionId}>{description}</Dialog.Description>}
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
export function ErrorText({ error }: { error: unknown }) {
  return error ? (
    <div role="alert" className="error">
      {readableError(error)}
    </div>
  ) : null;
}
export function CopyDialog({ value, close }: { value: string; close: () => void }) {
  const { t } = useTranslation();
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    field.current?.select();
  }, []);
  return (
    <Modal title={t('copy')} description={t('copyManual')} close={close}>
      <textarea ref={field} readOnly rows={8} value={value} />
    </Modal>
  );
}
export function useCopy(notify: (message: string) => void) {
  const { t } = useTranslation();
  const [manual, setManual] = useState<string | null>(null);
  return {
    copy: async (value: string) => {
      try {
        if (!navigator.clipboard || !window.isSecureContext) {
          setManual(value);
          return;
        }
        await navigator.clipboard.writeText(value);
        notify(t('copied'));
      } catch {
        setManual(value);
      }
    },
    dialog: manual !== null ? <CopyDialog value={manual} close={() => setManual(null)} /> : null,
  };
}
export function FileCard({
  file,
  preview,
  gallery = false,
}: {
  file: Attachment;
  preview: () => void;
  gallery?: boolean;
}) {
  const { t } = useTranslation();
  const [unsupported, setUnsupported] = useState(false);
  const isImage = file.thumbnail || /^image\/(?:jpeg|png|gif|webp|avif)$/.test(file.mime);
  const isVideo = file.mime.startsWith('video/');
  const isAudio = file.mime.startsWith('audio/');
  return (
    <div className={'attachment ' + (gallery ? 'gallery-file' : '')}>
      {isImage && !unsupported && (
        <button
          type="button"
          className="image-preview"
          onClick={preview}
          aria-label={t('preview') + ' ' + file.originalName}
        >
          <img
            src={fileUrl(file.id, file.thumbnail ? 'thumbnail' : 'stream')}
            alt={file.originalName}
            loading="lazy"
            onError={() => setUnsupported(true)}
          />
        </button>
      )}
      {isVideo && !unsupported && (
        <video
          controls
          playsInline
          preload="none"
          aria-label={file.originalName}
          src={fileUrl(file.id, 'stream')}
          onError={() => setUnsupported(true)}
        />
      )}
      {isAudio && !unsupported && (
        <audio
          controls
          preload="none"
          aria-label={file.originalName}
          src={fileUrl(file.id, 'stream')}
          onError={() => setUnsupported(true)}
        />
      )}
      {unsupported && <span className="muted">{t('unsupportedMedia')}</span>}
      <div className="file-meta">
        <FileText size={17} />
        <span>
          <strong>{file.originalName}</strong>
          <small>{bytes(file.size)}</small>
        </span>
        <a
          className="icon-btn"
          href={fileUrl(file.id, 'download')}
          title={t('download')}
          aria-label={t('download') + ' ' + file.originalName}
        >
          <ArrowDownToLine size={17} />
        </a>
      </div>
    </div>
  );
}
export function date(value: string, locale: string, style: 'short' | 'medium' | 'long' = 'medium') {
  return new Intl.DateTimeFormat(locale, { dateStyle: style }).format(new Date(value));
}
export function dayKey(value: string) {
  const d = new Date(value);
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].join('-');
}
export function itemText(item: Item) {
  return item.content || item.title || item.attachments.map((file) => file.originalName).join('\n');
}
