// Where files come in. The button is the way in everywhere; on a computer, dragging and pasting are
// shortcuts, and they are only mentioned there (a phone can do neither).

import type { ComponentChildren } from 'preact';
import { useRef } from 'preact/hooks';
import { t } from '../i18n';
import { IconPlus, IconUpload } from './icons';

type OnFiles = (files: File[]) => void;

/** A button that opens the file picker. Any file can be chosen: what Lookr cannot clean, it inspects. */
export function PickButton({ class: cls, label, children, onFiles }: { class: string; label?: string; children: ComponentChildren; onFiles: OnFiles }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <button type="button" class={cls} aria-label={label} title={label} onClick={() => input.current?.click()}>
        {children}
      </button>
      <input
        ref={input}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          const el = e.currentTarget;
          if (el.files?.length) onFiles([...el.files]);
          el.value = '';
        }}
      />
    </>
  );
}

const PASTE_KEYS = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘V' : 'Ctrl+V';

export function DropZone({ onFiles }: { onFiles: OnFiles }) {
  return (
    <div class="dropzone">
      <PickButton class="btn primary big" onFiles={onFiles}>
        <IconUpload size={20} />
        {t.drop.choose}
      </PickButton>
      <p class="drop-hint fine-only">
        {t.drop.drag}. {t.drop.paste(PASTE_KEYS)}
      </p>
      <p class="drop-formats">{t.drop.formats}</p>
    </div>
  );
}

export function AddButton({ onFiles, iconOnly = false }: { onFiles: OnFiles; iconOnly?: boolean }) {
  return (
    <PickButton class={iconOnly ? 'btn icon-only' : 'btn add-files'} label={iconOnly ? t.drop.more : undefined} onFiles={onFiles}>
      <IconPlus size={18} />
      {!iconOnly && t.drop.more}
    </PickButton>
  );
}
