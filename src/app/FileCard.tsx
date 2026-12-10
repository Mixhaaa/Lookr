// One file: what it reveals at a glance, what cleaning will do, and the result.

import type { FunctionComponent } from 'preact';
import { useState } from 'preact/hooks';
import { formatBytes, plan, type Analysis, type CleanOptions, type Kind, type WarningCode } from '../core';
import { t } from '../i18n';
import { currentOutput, type FileItem, type Output } from './files';
import {
  IconAlert,
  IconCamera,
  IconCheck,
  IconChevron,
  IconDownload,
  IconEyeOff,
  IconImage,
  IconInfo,
  IconKey,
  IconPin,
  IconShield,
  IconSparkle,
  IconUser,
  IconX,
} from './icons';
import { Inspector, SecretsList } from './Inspector';
import { KIND_ICONS, sourceTypeLabel } from './labels';
import type { StealthInfo } from './stealth';

type Tone = 'danger' | 'warn' | 'ai' | 'info' | 'muted' | 'ok';

interface Chip {
  tone: Tone;
  icon: FunctionComponent<{ size?: number }>;
  text: string;
}

function chipsFor(a: Analysis, stealth?: StealthInfo): Chip[] {
  const chips: Chip[] = [];
  const has = (k: Kind) => a.fields.some((f) => f.kind === k);
  const secrets = new Set<string>();
  for (const f of a.fields) for (const s of f.secrets) if (s.severity !== 'low') secrets.add(s.type + s.masked);
  for (const s of stealth?.secrets ?? []) if (s.severity !== 'low') secrets.add(s.type + s.masked);
  if (secrets.size) chips.push({ tone: 'danger', icon: IconKey, text: t.chips.secrets(secrets.size) });
  if (a.location || has('location')) chips.push({ tone: 'warn', icon: IconPin, text: t.chips.location });
  if (a.fields.some((f) => f.kind === 'device' && /serial|uniqueid/i.test(f.key))) chips.push({ tone: 'warn', icon: IconCamera, text: t.chips.device });
  if (has('author')) chips.push({ tone: 'warn', icon: IconUser, text: t.chips.author });
  if (a.ai.detected) chips.push({ tone: 'ai', icon: IconSparkle, text: t.chips.ai(a.ai.tools[0]) });
  if (has('ai-params') || stealth) chips.push({ tone: 'ai', icon: IconSparkle, text: t.chips.prompt });
  if (a.c2pa) chips.push({ tone: 'info', icon: IconShield, text: t.chips.c2pa });
  if (has('thumbnail')) chips.push({ tone: 'muted', icon: IconImage, text: t.chips.thumbnail });
  if (has('hidden') || stealth) chips.push({ tone: 'warn', icon: IconEyeOff, text: t.chips.hidden });
  if (!a.fields.some((f) => f.kind !== 'technical') && !stealth) chips.push({ tone: 'ok', icon: IconCheck, text: t.chips.clean });
  return chips;
}

const WARNING_TONE: Record<WarningCode | 'stealth-pixels', Tone> = {
  'hidden-video': 'warn',
  'hidden-data': 'warn',
  'thumbnail-may-differ': 'warn',
  'stealth-pixels': 'warn',
  'camera-credentials': 'info',
  'invisible-watermark': 'info',
  'durable-credentials': 'info',
  'remote-credentials': 'info',
  'unknown-critical-chunk': 'muted',
  'damaged-metadata': 'muted',
};

function Warnings({ codes }: { codes: Array<WarningCode | 'stealth-pixels'> }) {
  if (!codes.length) return null;
  const order: Tone[] = ['danger', 'warn', 'info', 'muted'];
  const sorted = [...codes].sort((x, y) => order.indexOf(WARNING_TONE[x]) - order.indexOf(WARNING_TONE[y]));
  return (
    <ul class="warnings">
      {sorted.map((c) => {
        const w = t.warnings[c];
        const Icon = WARNING_TONE[c] === 'warn' ? IconAlert : IconInfo;
        return (
          <li key={c} class={`warning ${WARNING_TONE[c]}`}>
            <Icon size={18} />
            <div>
              <strong>{w.title}.</strong> {w.body}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

function Result({ item, out, onDownload }: { item: FileItem; out: Output; onDownload: () => void }) {
  const a = item.analysis!;
  const r = out.result;
  const left = out.after?.fields ?? r.kept;
  const counts = new Map<Kind, number>();
  for (const f of left) counts.set(f.kind, (counts.get(f.kind) ?? 0) + 1);
  const rotated = a.fields.some((f) => f.key === 'Orientation' && f.value !== '1');
  return (
    <div class="result" role="status">
      <div class="result-head">
        <span class="done">
          <IconCheck size={18} />
          {t.result.done}
        </span>
        <span class="muted">{t.result.sizes(formatBytes(a.size), formatBytes(r.bytes.length))}</span>
        <button type="button" class="btn ghost small" onClick={onDownload}>
          <IconDownload size={16} />
          {t.file.downloadAgain}
        </button>
      </div>
      <ul class="checks">
        {out.check && <li class={out.check.imageIdentical ? 'ok' : 'bad'}>{out.check.imageIdentical ? t.result.identical : t.result.notIdentical}</li>}
        {out.check?.orientationKept && rotated && <li class="ok">{t.result.orientation}</li>}
        {r.notes.map((n) => (
          <li key={n} class="note">
            {t.notes[n].replace('{label}', sourceTypeLabel(r.aiLabel) ?? '')}
          </li>
        ))}
      </ul>
      <div class="rescan">
        <span class="muted">{t.result.rescan}:</span> {t.result.left(left.length)}
        {[...counts].map(([k, n]) => {
          const Icon = KIND_ICONS[k];
          return (
            <span key={k} class="chip muted">
              <Icon size={14} />
              {t.kinds[k].name} ×{n}
            </span>
          );
        })}
      </div>
    </div>
  );
}

interface Props {
  item: FileItem;
  options: CleanOptions;
  busy: boolean;
  onClean: (id: string) => void;
  onDownload: (id: string) => void;
  onRemove: (id: string) => void;
}

export function FileCard({ item, options, busy, onClean, onDownload, onRemove }: Props) {
  const [open, setOpen] = useState(false);
  const removeButton = (
    <button type="button" class="icon-btn" onClick={() => onRemove(item.id)} title={t.file.remove} aria-label={`${t.file.remove}: ${item.name}`}>
      <IconX size={18} />
    </button>
  );

  if (item.status !== 'ready' || !item.analysis) {
    return (
      <li class={`card ${item.status}`}>
        <div class="card-head">
          <div class="thumb-box placeholder" />
          <div class="card-title">
            <h3 title={item.name}>{item.name}</h3>
            <p class="meta">{item.status === 'reading' ? t.file.reading : item.error}</p>
          </div>
          {removeButton}
        </div>
      </li>
    );
  }

  const a = item.analysis;
  const p = plan(a, options);
  const out = currentOutput(item, options);
  const removeCount = [...p.decisions.values()].filter((d) => d === 'remove').length;
  const keepCount = a.fields.length - removeCount;
  const warnings: Array<WarningCode | 'stealth-pixels'> = [...a.warnings, ...(item.stealth ? (['stealth-pixels'] as const) : [])];

  return (
    <li class="card">
      <div class="card-head">
        <div class="thumb-box">{item.previewUrl && <img src={item.previewUrl} alt="" />}</div>
        <div class="card-title">
          <h3 title={item.name}>{item.name}</h3>
          <p class="meta">
            {a.format.toUpperCase()}
            {a.width && a.height ? ` · ${a.width}×${a.height}` : ''} · {formatBytes(a.size)} · {t.file.found(a.fields.length)}
          </p>
          <div class="chips">
            {chipsFor(a, item.stealth).map((c) => (
              <span key={c.text} class={`chip ${c.tone}`}>
                <c.icon size={14} />
                {c.text}
              </span>
            ))}
          </div>
        </div>
        {removeButton}
      </div>

      <SecretsList a={a} stealth={item.stealth} />
      <Warnings codes={warnings} />

      {!out && (
        <div class="plan">
          {p.unchanged ? (
            <p>{t.file.unchanged}</p>
          ) : (
            <>
              <p>
                <strong>{t.file.willRemove(removeCount)}</strong>
                {keepCount > 0 && <span class="muted"> · {t.file.willKeep(keepCount)}</span>}
              </p>
              {p.aiLabel && (
                <p class="plan-note ai">
                  <IconSparkle size={16} />
                  {t.file.willWriteLabel}: {sourceTypeLabel(p.aiLabel)}
                </p>
              )}
              {p.c2paInvalidated && (
                <p class="plan-note info">
                  <IconShield size={16} />
                  {t.file.willInvalidate}
                </p>
              )}
            </>
          )}
        </div>
      )}

      {out && <Result item={item} out={out} onDownload={() => onDownload(item.id)} />}

      <div class="card-actions">
        {!out && (
          <button type="button" class={p.unchanged ? 'btn' : 'btn primary'} disabled={busy} onClick={() => onClean(item.id)}>
            <IconDownload size={18} />
            {p.unchanged ? t.file.downloadOriginal : t.file.clean}
          </button>
        )}
        <button type="button" class="btn ghost" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? t.file.hideDetails : t.file.details}
          <IconChevron size={16} />
        </button>
      </div>

      {open && <Inspector a={a} decisions={p.decisions} aiLabel={p.aiLabel} stealth={item.stealth} />}
    </li>
  );
}
