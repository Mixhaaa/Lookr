// The page: the home page until files are chosen, then the workspace (the mode, the files and what to
// do with them). On a phone the main action stays in a bar at the bottom of the screen.

import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { PRESETS, REMOVABLE_KINDS, type CleanOptions, type PresetId } from '../core';
import { applyDocument, lang as startLang, setLang, t, type Lang } from '../i18n';
import { canShareFiles, prefersShare, saveBlob, shareFiles } from './download';
import { AddButton } from './DropZone';
import { exampleFile, type Example } from './examples';
import { FileCard } from './FileCard';
import { checkOutput, cleanItem, currentOutput, loadFile, newItem, releaseItem, type FileItem, type Output } from './files';
import { Home } from './Home';
import { IconCode, IconDownload, IconShare, IconX, Logo } from './icons';
import { takeSharedFiles } from './inbox';
import { outputName } from './names';
import { loadPref, savePref } from './prefs';
import { PresetPicker } from './PresetPicker';
import { LangSwitch, ThemeSwitch } from './Settings';
import { applyTheme, onSystemTheme, setTheme, storedTheme, type ThemePref } from './theme';
import { zipBlobs } from './zip';

// Set by the GitHub Pages workflow; a local build without it simply shows no source link.
const REPO_URL: string | undefined = import.meta.env.VITE_REPO_URL || undefined;

type How = 'download' | 'share';

/** A message at the bottom of the screen: an error, or a list that was emptied (with Undo). */
interface Notice {
  text: string;
  undo?: boolean;
}

const PRESET_IDS: PresetId[] = ['privacy', 'location', 'prompt', 'everything', 'custom'];
const isPreset = (v: unknown): v is PresetId => typeof v === 'string' && (PRESET_IDS as string[]).includes(v);
const isBool = (v: unknown): v is boolean => typeof v === 'boolean';
const isOptions = (v: unknown): v is CleanOptions => {
  const o = v as CleanOptions;
  return !!o && Array.isArray(o.remove) && o.remove.every((k) => REMOVABLE_KINDS.includes(k)) && typeof o.removeSensitive === 'boolean';
};
const DEFAULT_CUSTOM: CleanOptions = { remove: [...PRESETS.privacy.remove], removeSensitive: true };

export function App() {
  const [lang, setLangState] = useState<Lang>(startLang);
  const [theme, setThemeState] = useState<ThemePref>(storedTheme);
  const [files, setFiles] = useState<FileItem[]>([]);
  const [preset, setPresetState] = useState<PresetId>(() => loadPref('preset', 'privacy', isPreset));
  const [custom, setCustomState] = useState<CleanOptions>(() => loadPref('custom', DEFAULT_CUSTOM, isOptions));
  const [neutral, setNeutralState] = useState<boolean>(() => loadPref('neutral-names', false, isBool));
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>();
  // What screen readers are told (results, a list that was emptied): a live region that is always on the page.
  const [announcement, setAnnouncement] = useState('');
  const filesRef = useRef(files);
  filesRef.current = files;
  // The files of a list that was just emptied, until it can no longer be undone.
  const cleared = useRef<FileItem[] | undefined>(undefined);
  // On a phone the share sheet (Save Image, WhatsApp…) is the main way to keep a file; on a computer, downloading.
  const share = useMemo(prefersShare, []);

  const options = useMemo(() => (preset === 'custom' ? custom : PRESETS[preset]), [preset, custom]);
  const setPreset = (p: PresetId) => (setPresetState(p), savePref('preset', p));
  const setCustom = (o: CleanOptions) => (setCustomState(o), savePref('custom', o));
  const setNeutral = (on: boolean) => (setNeutralState(on), savePref('neutral-names', on));

  useEffect(() => applyDocument(), []);
  useEffect(() => {
    applyTheme(theme);
    return theme === 'auto' ? onSystemTheme(() => applyTheme('auto')) : undefined;
  }, [theme]);

  const changeLang = (l: Lang) => {
    setLang(l);
    setLangState(l);
  };
  const changeTheme = (p: ThemePref) => {
    setTheme(p);
    setThemeState(p);
  };

  const say = useCallback((text: string) => setNotice({ text }), []);
  const announce = useCallback((text: string) => setAnnouncement((prev) => (prev === text ? `${text}\u00a0` : text)), []);
  const forgetCleared = () => {
    for (const f of cleared.current ?? []) releaseItem(f);
    cleared.current = undefined;
  };
  const closeNotice = () => {
    if (notice?.undo) forgetCleared();
    setNotice(undefined);
  };
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => {
      if (notice.undo) forgetCleared();
      setNotice(undefined);
    }, notice.undo ? 10000 : 8000);
    return () => clearTimeout(timer);
  }, [notice]);

  const update = (id: string, fn: (f: FileItem) => FileItem) => setFiles((list) => list.map((f) => (f.id === id ? fn(f) : f)));

  const addFiles = useCallback(async (list: File[]) => {
    const items = list.map(newItem);
    setFiles((cur) => [...cur, ...items]);
    // One at a time keeps the page responsive with large batches.
    for (const item of items) {
      const loaded = await loadFile(item);
      setFiles((cur) => {
        if (!cur.some((f) => f.id === item.id)) {
          // Removed while it was read; if the list was emptied, emptying it can still be undone.
          if (cleared.current?.some((f) => f.id === item.id)) cleared.current = cleared.current.map((f) => (f.id === item.id ? loaded : f));
          else releaseItem(loaded);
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

  // Files shared to Lookr from another app (Android): the service worker left them in the inbox.
  useEffect(() => {
    if (!new URLSearchParams(location.search).has('shared')) return;
    history.replaceState(null, '', location.pathname);
    takeSharedFiles()
      .then((list) => (list.length ? addFiles(list) : undefined))
      .catch((e) => console.error(e));
  }, [addFiles]);

  // From the home page to the workspace: start at the top, with the focus on the page's heading.
  const hasFiles = files.length > 0;
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (!hasFiles) return;
    window.scrollTo({ top: 0 });
    heading.current?.focus({ preventScroll: true });
  }, [hasFiles]);

  // Neutral names are numbered per kind: foto-1.jpg, foto-2.jpg, video-1.mp4, audio-1.mp3…
  const numbers = useMemo(() => {
    const n = new Map<string, number>();
    const count = new Map<string, number>();
    for (const f of files) {
      if (!f.analysis) continue;
      const next = (count.get(f.analysis.media) ?? 0) + 1;
      count.set(f.analysis.media, next);
      n.set(f.id, next);
    }
    return n;
  }, [files]);

  const nameFor = (item: FileItem, out: Output) => outputName(item.name, item.analysis!, numbers.get(item.id) ?? 1, neutral, out.result.changed);

  /** What a screen reader hears once a clean copy has been checked. */
  const announceOutput = (item: FileItem, out: Output) => {
    const name = nameFor(item, out);
    if (!out.result.changed) return announce(t.result.announceNothing(name));
    const left = (out.after?.fields ?? out.result.kept).filter((f) => f.kind !== 'technical').length;
    announce(t.result.announce(name, left));
  };

  /** The clean copy for the current options, made now if needed. Synchronous: the share sheet must open in the same click. */
  const outputFor = (item: FileItem): Output => {
    const existing = currentOutput(item, options);
    if (existing) return existing;
    const out = cleanItem(item, options);
    update(item.id, (f) => ({ ...f, output: out }));
    if (out.checking) {
      void checkOutput(item, out).then((done) => {
        update(item.id, (f) => (f.output === out ? { ...f, output: done } : f));
        announceOutput(item, done);
      });
    } else announceOutput(item, out);
    return out;
  };

  const download = async (list: File[]) => {
    if (list.length === 1) return saveBlob(list[0], list[0].name);
    setBusy(true);
    try {
      saveBlob(await zipBlobs(list.map((f) => ({ name: f.name, blob: f }))), t.batch.zipName);
    } catch (e) {
      console.error(e);
      say(t.file.errors.unknown);
    } finally {
      setBusy(false);
    }
  };

  const deliver = (list: File[], how: How) => {
    if (how === 'download') return void download(list);
    void shareFiles(list).then((outcome) => {
      // A type the share sheet does not take (a .mov on Android…): download instead.
      if (outcome === 'unsupported') void download(list);
      else if (outcome === 'failed') say(t.file.errors.shareFailed);
    });
  };

  const fileOf = (item: FileItem) => {
    const out = outputFor(item);
    return new File([out.blob], nameFor(item, out), { type: out.blob.type });
  };

  const cleanOne = (id: string, how: How) => {
    const item = filesRef.current.find((f) => f.id === id);
    if (item?.analysis) deliver([fileOf(item)], how);
  };

  const cleanable = files.filter((f) => f.status === 'ready' && f.analysis);
  const cleanAll = (how: How) => {
    const ready = filesRef.current.filter((f) => f.status === 'ready' && f.analysis);
    if (ready.length && !busy) deliver(ready.map(fileOf), how);
  };

  const remove = (id: string) =>
    setFiles((list) => {
      const f = list.find((x) => x.id === id);
      if (f) releaseItem(f);
      return list.filter((x) => x.id !== id);
    });

  // Emptying the list can be undone for a few seconds (the files are only forgotten after that).
  const clearAll = () => {
    const list = filesRef.current;
    if (!list.length) return;
    forgetCleared();
    cleared.current = list;
    setFiles([]);
    const text = t.batch.cleared(list.length);
    setNotice({ text, undo: true });
    announce(text);
  };

  const undoClear = () => {
    const list = cleared.current;
    cleared.current = undefined;
    setNotice(undefined);
    if (list) setFiles((cur) => [...list, ...cur]);
  };

  const loadExample = (ex: Example) => {
    exampleFile(ex)
      .then((f) => addFiles([f]))
      .catch((e) => console.error(e));
  };

  const n = cleanable.length;
  const reading = files.some((f) => f.status === 'reading');
  const mainHow: How = share ? 'share' : 'download';
  // Once every file has its clean copy, these buttons only hand it over again.
  const done = n > 0 && cleanable.every((f) => currentOutput(f, options));
  const downloadLabel = done ? (n === 1 ? t.file.download : t.batch.zip) : t.batch.cleanAll(n);
  const shareLabel = done ? t.batch.shareDone(n) : t.batch.shareAll(n);

  return (
    <div class="app">
      <header class="top">
        <a
          class="brand"
          href="./"
          onClick={(e) => {
            // Back to the home page without reloading it.
            e.preventDefault();
            clearAll();
            window.scrollTo({ top: 0 });
          }}
        >
          <Logo />
          <span>{t.app.name}</span>
        </a>
        <div class="top-tools">
          <ThemeSwitch value={theme} onChange={changeTheme} />
          <LangSwitch value={lang} onChange={changeLang} />
          {REPO_URL && (
            <a class="top-link" href={REPO_URL} target="_blank" rel="noopener noreferrer" title={t.app.source}>
              <IconCode size={18} />
              <span>{t.app.source}</span>
            </a>
          )}
        </div>
      </header>

      <main class={hasFiles ? 'workspace' : 'home'}>
        {!hasFiles ? (
          <Home onFiles={(l) => void addFiles(l)} onExample={loadExample} />
        ) : (
          <>
            <h1 class="sr-only" ref={heading} tabIndex={-1}>
              {t.app.tagline}
            </h1>
            <aside class="side">
              <div class="desk-only">
                <AddButton onFiles={(l) => void addFiles(l)} />
              </div>
              <PresetPicker preset={preset} onPreset={setPreset} custom={custom} onCustom={setCustom} neutral={neutral} onNeutral={setNeutral} />
              {n > 1 && (
                <div class="batch desk-only">
                  <button type="button" class="btn primary" disabled={busy || reading} onClick={() => cleanAll('download')}>
                    <IconDownload size={18} />
                    {busy ? t.batch.working : downloadLabel}
                  </button>
                  {canShareFiles && (
                    <button type="button" class="btn" disabled={busy || reading} onClick={() => cleanAll('share')}>
                      <IconShare size={18} />
                      {shareLabel}
                    </button>
                  )}
                  {t.batch.cleanable(n, files.length) && <p class="muted small">{t.batch.cleanable(n, files.length)}</p>}
                </div>
              )}
            </aside>

            <section class={n === 1 ? 'list single' : 'list'} aria-labelledby="files-title" aria-busy={reading}>
              <div class="list-head">
                <h2 id="files-title">
                  {t.batch.title} <span class="count">{files.length}</span>
                </h2>
                <button type="button" class="btn ghost small" onClick={clearAll}>
                  {t.batch.clear}
                </button>
              </div>
              <ul class="files">
                {files.map((f) => (
                  <FileCard
                    key={f.id}
                    item={f}
                    index={numbers.get(f.id) ?? 1}
                    options={options}
                    neutral={neutral}
                    busy={busy}
                    share={share}
                    onClean={cleanOne}
                    onRemove={remove}
                  />
                ))}
              </ul>
            </section>

            <div class="action-bar mobile-only">
              {n > 0 ? (
                <>
                  <AddButton onFiles={(l) => void addFiles(l)} iconOnly />
                  <button type="button" class="btn primary" disabled={busy || reading} onClick={() => cleanAll(mainHow)}>
                    {mainHow === 'share' ? <IconShare size={18} /> : <IconDownload size={18} />}
                    {busy ? t.batch.working : mainHow === 'share' ? shareLabel : downloadLabel}
                  </button>
                </>
              ) : (
                <AddButton onFiles={(l) => void addFiles(l)} />
              )}
            </div>
          </>
        )}
        {notice && (
          <div class="notice" role={notice.undo ? undefined : 'alert'}>
            <span>{notice.text}</span>
            {notice.undo && (
              <button type="button" class="btn ghost small" onClick={undoClear}>
                {t.batch.undo}
              </button>
            )}
            <button type="button" class="icon-btn" aria-label={t.app.close} onClick={closeNotice}>
              <IconX size={16} />
            </button>
          </div>
        )}
        <div class="sr-only" role="status" aria-live="polite" aria-atomic="true">
          {announcement}
        </div>
      </main>

      <footer class="foot">
        <p>{t.footer.limits}</p>
        <p class="muted">
          {t.footer.license}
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
