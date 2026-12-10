import { useRef } from 'preact/hooks';
import { t } from '../i18n';
import { IconUpload } from './icons';

interface Props {
  compact: boolean;
  onFiles: (files: File[]) => void;
}

export function DropZone({ compact, onFiles }: Props) {
  const input = useRef<HTMLInputElement>(null);
  const open = () => input.current?.click();
  return (
    <div
      class={compact ? 'dropzone compact' : 'dropzone'}
      role="button"
      tabIndex={0}
      onClick={open}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          open();
        }
      }}
    >
      <IconUpload size={compact ? 20 : 34} />
      <div>
        <p class="drop-title">
          {t.drop.title} {t.drop.or} <span class="link">{t.drop.choose}</span>
        </p>
        {!compact && (
          <p class="drop-hint">
            {t.drop.paste} {t.drop.formats}
          </p>
        )}
      </div>
      <input
        ref={input}
        type="file"
        accept="image/*,.jpg,.jpeg,.png,.webp"
        multiple
        hidden
        onClick={(e) => e.stopPropagation()}
        onChange={(e) => {
          const el = e.currentTarget as HTMLInputElement;
          if (el.files?.length) onFiles([...el.files]);
          el.value = '';
        }}
      />
    </div>
  );
}
