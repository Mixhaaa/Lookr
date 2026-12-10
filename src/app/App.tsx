import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { PRESETS, type CleanOptions, type PresetId } from '../core';
import { t } from '../i18n';
import { cleanName, saveBytes, saveZip } from './download';
import { DropZone } from './DropZone';
import { FileCard } from './FileCard';
import { cleanItem, currentOutput, loadFile, mimeOf, newItem, type FileItem } from './files';
import { IconCheck, IconDownload, IconKey, IconLock, IconPin, IconSparkle, IconWifiOff, Logo } from './icons';

const FEATURE_ICONS = [IconPin, IconSparkle, IconKey, IconCheck];
import { PresetPicker } from './PresetPicker';

// Set by the GitHub Pages workflow; a local build without it simply shows no source link.
const REPO_URL: string | undefined = import.meta.env.VITE_REPO_URL || undefined;

const EXAMPLES: Array<{ label: string; name: string; type: string; load: () => Promise<{ default: string }> }> = [
  { label: t.examples.camera, name: 'foto-cumple.jpg', type: 'image/jpeg', load: () => import('../examples/camera.jpg?inline') },
  { label: t.examples.comfy, name: 'comfyui_00042_.png', type: 'image/png', load: () => import('../examples/ai-comfyui.png?inline') },
  { label: t.examples.c2pa, name: 'retrato-editado.webp', type: 'image/webp', load: () => import('../examples/c2pa-edit.webp?inline') },
];

/** Vite inlines the examples as data: URLs; decoding them needs no network request. */
function dataUrlToBytes(url: string): Uint8Array {
  const bin = atob(url.slice(url.indexOf(',') + 1));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function App() {
  const [files, setFiles] = useState<FileItem[]>([]);
  const [preset, setPreset] = useState<PresetId>('privacy');
  const [custom, setCustom] = useState<CleanOptions>({ ...PRESETS.privacy, remove: [...PRESETS.privacy.remove] });
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const filesRef = useRef(files);
  filesRef.current = files;

  const options = useMemo(() => (preset === 'custom' ? custom : PRESETS[preset]), [preset, custom]);

  const update = (id: string, fn: (f: FileItem) => FileItem) => setFiles((list) => list.map((f) => (f.id === id ? fn(f) : f)));

  const addFiles = useCallback(async (list: File[]) => {
    const items = list.map((f) => ({ file: f, item: newItem(f) }));
    setFiles((cur) => [...cur, ...items.map((x) => x.item)]);
    // One at a time keeps the page responsive with large batches.
    for (const { file, item } of items) {
      const loaded = await loadFile(item, file);
      setFiles((cur) => {
        if (!cur.some((f) => f.id === item.id)) {
          if (loaded.previewUrl) URL.revokeObjectURL(loaded.previewUrl);
          return cur;
        }
        return cur.map((f) => (f.id === item.id ? loaded : f));
      });
    }
  }, []);

  // Drag and drop anywhere on the page, and paste.
  useEffect(() => {
    let depth = 0;
    const hasFiles = (e: DragEvent) => !!e.dataTransfer && [...e.dataTransfer.types].includes('Files');
    const enter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth++;
      setDragging(true);
    };
    const over = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    };
    const leave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      depth = Math.max(0, depth - 1);
      if (!depth) setDragging(false);
    };
    const drop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      setDragging(false);
      const list = [...(e.dataTransfer?.files ?? [])];
      if (list.length) void addFiles(list);
    };
    const paste = (e: ClipboardEvent) => {
      const list = [...(e.clipboardData?.files ?? [])];
      if (list.length) {
        e.preventDefault();
        void addFiles(list);
      }
    };
    window.addEventListener('dragenter', enter);
    window.addEventListener('dragover', over);
    window.addEventListener('dragleave', leave);
    window.addEventListener('drop', drop);
    window.addEventListener('paste', paste);
    return () => {
      window.removeEventListener('dragenter', enter);
      window.removeEventListener('dragover', over);
      window.removeEventListener('dragleave', leave);
      window.removeEventListener('drop', drop);
      window.removeEventListener('paste', paste);
    };
  }, [addFiles]);

  const outputFor = (item: FileItem) => {
    const existing = currentOutput(item, options);
    if (existing) return existing;
    const out = cleanItem(item, options);
    update(item.id, (f) => ({ ...f, output: out }));
    return out;
  };

  const download = (id: string) => {
    const item = filesRef.current.find((f) => f.id === id);
    if (!item?.analysis) return;
    const out = outputFor(item);
    const name = out.result.changed ? cleanName(item.name, t.suffix) : item.name;
    saveBytes(out.result.bytes, name, mimeOf(item));
  };

  const cleanAll = async () => {
    const ready = filesRef.current.filter((f) => f.status === 'ready' && f.analysis);
    if (!ready.length) return;
    setBusy(true);
    await new Promise((r) => setTimeout(r, 20)); // let the "working" state paint
    try {
      const outs = ready.map((item) => ({ item, out: outputFor(item) }));
      if (outs.length === 1) download(outs[0].item.id);
      else
        saveZip(
          outs.map(({ item, out }) => ({ name: out.result.changed ? cleanName(item.name, t.suffix) : item.name, bytes: out.result.bytes })),
          t.batch.zipName,
        );
    } finally {
      setBusy(false);
    }
  };

  const remove = (id: string) =>
    setFiles((list) => {
      const f = list.find((x) => x.id === id);
      if (f?.previewUrl) URL.revokeObjectURL(f.previewUrl);
      return list.filter((x) => x.id !== id);
    });

  const clearAll = () =>
    setFiles((list) => {
      for (const f of list) if (f.previewUrl) URL.revokeObjectURL(f.previewUrl);
      return [];
    });

  const loadExample = async (ex: (typeof EXAMPLES)[number]) => {
    const { default: url } = await ex.load();
    await addFiles([new File([dataUrlToBytes(url) as Uint8Array<ArrayBuffer>], ex.name, { type: ex.type })]);
  };

  const readyCount = files.filter((f) => f.status === 'ready').length;

  return (
    <div class="app">
      <header class="top">
        <a class="brand" href="./" aria-label={t.app.name}>
          <Logo />
          <span>{t.app.name}</span>
        </a>
        <span class="offline-badge" title={t.app.privacyDetail}>
          <IconWifiOff size={16} />
          {t.app.privacy.split('.')[0]}
        </span>
        {REPO_URL && (
          <a class="top-link" href={REPO_URL} target="_blank" rel="noopener noreferrer">
            {t.app.source}
          </a>
        )}
      </header>

      <main>
        {!files.length && (
          <section class="hero">
            <h1>{t.app.tagline}</h1>
            <p class="lead">{t.app.intro}</p>
          </section>
        )}

        <DropZone compact={files.length > 0} onFiles={(l) => void addFiles(l)} />

        {!files.length && (
          <>
            <div class="examples">
              <span>{t.drop.examples}</span>
              {EXAMPLES.map((ex) => (
                <button key={ex.name} type="button" class="btn ghost small" onClick={() => void loadExample(ex)}>
                  {ex.label}
                </button>
              ))}
            </div>
            <ul class="features">
              {t.features.map((f, i) => {
                const Icon = FEATURE_ICONS[i];
                return (
                  <li key={f.title}>
                    <Icon size={22} />
                    <strong>{f.title}</strong>
                    {f.body}
                  </li>
                );
              })}
            </ul>
            <p class="privacy-note">
              <IconLock size={18} />
              <span>
                <strong>{t.app.privacy}</strong> {t.app.privacyDetail}
              </span>
            </p>
          </>
        )}

        {files.length > 0 && <PresetPicker preset={preset} onPreset={setPreset} custom={custom} onCustom={setCustom} />}

        {files.length > 1 && (
          <div class="batch">
            <span class="muted">{t.batch.summary(files.length)}</span>
            <button type="button" class="btn primary" disabled={busy || !readyCount} onClick={() => void cleanAll()}>
              <IconDownload size={18} />
              {busy ? t.batch.working : t.batch.cleanAll}
            </button>
            <button type="button" class="btn ghost" onClick={clearAll}>
              {t.batch.clear}
            </button>
          </div>
        )}

        <ul class="files" aria-live="polite">
          {files.map((f) => (
            <FileCard key={f.id} item={f} options={options} busy={busy} onClean={download} onDownload={download} onRemove={remove} />
          ))}
        </ul>
      </main>

      <footer class="foot">
        <p>{t.footer.limits}</p>
        <p class="muted">
          {t.footer.license} {t.footer.noTracking}
          {REPO_URL && (
            <>
              {' '}
              <a href={REPO_URL} target="_blank" rel="noopener noreferrer">
                {t.app.source}
              </a>
            </>
          )}
        </p>
      </footer>

      {dragging && (
        <div class="overlay" aria-hidden="true">
          <div>{t.drop.overlay}</div>
        </div>
      )}
    </div>
  );
}
