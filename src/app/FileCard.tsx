// One file: what it reveals at a glance, what cleaning will do, and the result. Files Lookr cannot
// clean get a card that says what they really are and what they reveal, and how to clean them.

import { Fragment, type FunctionComponent } from 'preact';
import { useState } from 'preact/hooks';
import { plan, type Analysis, type CleanOptions, type Field, type FileType, type Inspection, type InspectWarning, type Kind, type WarningCode } from '../core';
import { formatSize, t } from '../i18n';
import { canShareFiles } from './download';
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
  IconShare,
  IconShield,
  IconSparkle,
  IconUser,
  IconX,
} from './icons';
import { hasSerious, Inspector, SecretsList } from './Inspector';
import { FAMILY_ICONS, KIND_ICONS, sourceTypeLabel } from './labels';
import { formatLabel, nameRevealsDate, outputName } from './names';

type Tone = 'danger' | 'warn' | 'ai' | 'info' | 'muted' | 'ok';
type How = 'download' | 'share';

interface Chip {
  tone: Tone;
  icon: FunctionComponent<{ size?: number }>;
  text: string;
}

function ChipList({ chips }: { chips: Chip[] }) {
  if (!chips.length) return null;
  return (
    <div class="chips">
      {chips.map((c) => (
        <span key={c.text} class={`chip ${c.tone}`}>
          <c.icon size={14} />
          {c.text}
        </span>
      ))}
    </div>
  );
}

/** Width × height as the picture is shown: EXIF orientations 5 to 8 turn it a quarter. */
function size(a: Analysis): string {
  const turned = a.fields.some((f) => f.key === 'Orientation' && /^[5-8]$/.test(f.value));
  return turned ? `${a.height}×${a.width}` : `${a.width}×${a.height}`;
}

/** A file name that wraps after "_" or "-" (IMG_20260501_ / 102030.jpg) rather than inside a word. */
function FileName({ name }: { name: string }) {
  const parts = name.match(/[^_-]+[_-]*|[_-]+/g) ?? [name];
  return (
    <>
      {parts.map((p, i) => (
        <Fragment key={i}>
          {i > 0 && <wbr />}
          {p}
        </Fragment>
      ))}
    </>
  );
}

/** Short facts (JPEG · 640×480 · 36 KB): the line wraps between them, never inside one. */
function Facts({ items, lead = false }: { items: string[]; lead?: boolean }) {
  return (
    <>
      {items.filter(Boolean).map((s, i) => (
        <Fragment key={i}>
          {(lead || i > 0) && ' · '}
          <span class="fact">{s}</span>
        </Fragment>
      ))}
    </>
  );
}

function seriousCount(fields: Field[], extra: Array<{ severity: string; type: string; masked: string }> = []): number {
  const set = new Set<string>();
  for (const s of [...fields.flatMap((f) => f.secrets), ...extra]) if (s.severity !== 'low') set.add(s.type + s.masked);
  return set.size;
}

function chipsFor(item: FileItem, a: Analysis, warnings: Array<WarningCode | 'stealth-pixels'>): Chip[] {
  const chips: Chip[] = [];
  const stealth = item.stealth;
  const has = (k: Kind) => a.fields.some((f) => f.kind === k);
  const secrets = seriousCount(a.fields, [...(stealth?.secrets ?? []), ...(a.content ?? []).flatMap((c) => c.secrets)]);
  if (secrets) chips.push({ tone: 'danger', icon: IconKey, text: t.chips.secrets(secrets) });
  if (a.location || has('location')) chips.push({ tone: 'warn', icon: IconPin, text: t.chips.location });
  if (a.fields.some((f) => f.kind === 'device' && /serial|uniqueid/i.test(f.key))) chips.push({ tone: 'warn', icon: IconCamera, text: t.chips.device });
  if (has('author')) chips.push({ tone: 'warn', icon: IconUser, text: t.chips.author });
  if (a.ai.detected) chips.push({ tone: 'ai', icon: IconSparkle, text: t.chips.ai(a.ai.tools[0]) });
  if (has('ai-params') || stealth) chips.push({ tone: 'ai', icon: IconSparkle, text: t.chips.prompt });
  if (a.c2pa) chips.push({ tone: 'info', icon: IconShield, text: t.chips.c2pa });
  // A warning below already says it: no chip for it.
  if (has('thumbnail') && !warnings.includes('thumbnail-may-differ')) chips.push({ tone: 'muted', icon: IconImage, text: t.chips.thumbnail });
  if (has('hidden') && !warnings.some((w) => w === 'hidden-video' || w === 'hidden-data')) chips.push({ tone: 'warn', icon: IconEyeOff, text: t.chips.hidden });
  if (nameRevealsDate(item.name)) chips.push({ tone: 'muted', icon: IconInfo, text: t.file.nameDate });
  if (!a.fields.some((f) => f.kind !== 'technical') && !stealth) chips.push({ tone: 'ok', icon: IconCheck, text: t.chips.clean });
  return chips;
}

const WARNING_TONE: Record<WarningCode | 'stealth-pixels' | InspectWarning, Tone> = {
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
  truncated: 'info',
  'disguised-program': 'danger',
  'misleading-name': 'danger',
  'extension-mismatch': 'warn',
  runnable: 'warn',
  macros: 'warn',
  javascript: 'warn',
  attachments: 'info',
  'pdf-javascript': 'warn',
  'mac-metadata': 'warn',
  encrypted: 'info',
  partial: 'info',
};

/** Warnings that stay true after cleaning: they are about the pixels, not the metadata. */
const LASTING = new Set<string>(['invisible-watermark', 'durable-credentials', 'stealth-pixels']);

function text(code: WarningCode | 'stealth-pixels' | InspectWarning): { title: string; body: string } {
  return code in t.warnings ? t.warnings[code as WarningCode] : t.inspectWarnings[code as InspectWarning];
}

function WarningItem({ code }: { code: WarningCode | 'stealth-pixels' | InspectWarning }) {
  const w = text(code);
  const tone = WARNING_TONE[code];
  const Icon = tone === 'warn' || tone === 'danger' ? IconAlert : IconInfo;
  return (
    <li class={`warning ${tone}`}>
      <Icon size={18} />
      <div>
        <strong>{w.title}.</strong> {w.body}
      </div>
    </li>
  );
}

/** Warnings that ask for attention are shown; the ones that only inform are folded. */
function Warnings({ codes }: { codes: Array<WarningCode | 'stealth-pixels' | InspectWarning> }) {
  if (!codes.length) return null;
  const order: Tone[] = ['danger', 'warn', 'info', 'muted'];
  const sorted = [...codes].sort((x, y) => order.indexOf(WARNING_TONE[x]) - order.indexOf(WARNING_TONE[y]));
  const shown = sorted.filter((c) => WARNING_TONE[c] === 'danger' || WARNING_TONE[c] === 'warn');
  const folded = sorted.filter((c) => !shown.includes(c));
  return (
    <>
      {shown.length > 0 && (
        <ul class="warnings">
          {shown.map((c) => (
            <WarningItem key={c} code={c} />
          ))}
        </ul>
      )}
      {folded.length > 0 && (
        <details class="more-info">
          <summary>
            <IconInfo size={16} />
            {t.file.moreInfo(folded.length)}
            <IconChevron size={16} />
          </summary>
          <ul class="warnings">
            {folded.map((c) => (
              <WarningItem key={c} code={c} />
            ))}
          </ul>
        </details>
      )}
    </>
  );
}

function CardPreview({ item, family }: { item: FileItem; family: keyof typeof FAMILY_ICONS }) {
  const [failed, setFailed] = useState(false);
  const Icon = FAMILY_ICONS[family];
  if (item.previewUrl && !failed) {
    return (
      <div class="thumb-box">
        {item.previewKind === 'video' ? (
          <video src={`${item.previewUrl}#t=0.1`} muted playsInline preload="metadata" tabIndex={-1} aria-hidden="true" onError={() => setFailed(true)} />
        ) : (
          <img src={item.previewUrl} alt="" onError={() => setFailed(true)} />
        )}
      </div>
    );
  }
  return (
    <div class="thumb-box icon" aria-hidden="true">
      <Icon size={30} />
    </div>
  );
}

function RemoveButton({ item, onRemove }: { item: FileItem; onRemove: (id: string) => void }) {
  return (
    <button type="button" class="icon-btn" onClick={() => onRemove(item.id)} title={t.file.remove} aria-label={`${t.file.remove}: ${item.name}`}>
      <IconX size={18} />
    </button>
  );
}

function SaveButtons({ onSave, primary }: { onSave: (how: How) => void; primary?: How }) {
  return (
    <>
      {canShareFiles && (
        <button type="button" class={primary === 'share' ? 'btn primary small' : 'btn ghost small'} onClick={() => onSave('share')}>
          <IconShare size={16} />
          {t.file.share}
        </button>
      )}
      <button type="button" class={primary === 'download' ? 'btn primary small' : 'btn ghost small'} onClick={() => onSave('download')}>
        <IconDownload size={16} />
        {t.file.download}
      </button>
    </>
  );
}

function Result({ item, out, name, neutral, onSave }: { item: FileItem; out: Output; name: string; neutral: boolean; onSave: (how: How) => void }) {
  const a = item.analysis!;
  const r = out.result;
  const left = out.after?.fields ?? r.kept;
  const personal = left.filter((f) => f.kind !== 'technical');
  const counts = new Map<Kind, number>();
  for (const f of personal) counts.set(f.kind, (counts.get(f.kind) ?? 0) + 1);
  // About the picture itself: a rotated photo inside a document is not news.
  const rotated = (a.media === 'image' || a.media === 'video') && a.fields.some((f) => f.key === 'Orientation' && f.value !== '1');
  return (
    <div class="result">
      <div class="result-head">
        <span class="done">
          <IconCheck size={18} />
          {t.result.done}
        </span>
        <span class="muted">{t.result.sizes(formatSize(a.size), formatSize(r.size))}</span>
        <span class="result-actions">
          <SaveButtons onSave={onSave} />
        </span>
      </div>
      <ul class="checks">
        {out.checking && <li class="note">{t.result.checking}</li>}
        {out.check && <li class={out.check.imageIdentical ? 'ok' : 'bad'}>{out.check.imageIdentical ? t.result.identical[a.media] : t.result.notIdentical}</li>}
        {out.check?.orientationKept && rotated && <li class="ok">{t.result.orientation}</li>}
        {r.notes.map((n) => (
          <li key={n} class="note">
            {t.notes[n].replace('{label}', sourceTypeLabel(r.aiLabel) ?? '')}
          </li>
        ))}
      </ul>
      {!out.checking && (
        <div class="rescan">
          {personal.length === 0 ? (
            <span>
              <strong>{t.result.noPersonal}</strong> {t.result.onlyTechnical(left.length, a.media)}
            </span>
          ) : (
            <>
              <span>{t.result.left(personal.length)}</span>
              {[...counts].map(([k, n]) => {
                const Icon = KIND_ICONS[k];
                return (
                  <span key={k} class="chip muted">
                    <Icon size={14} />
                    {t.kinds[k].name} ×{n}
                  </span>
                );
              })}
            </>
          )}
        </div>
      )}
      {neutral && <p class="muted small">{t.result.savedAs(name)}</p>}
    </div>
  );
}

/** The icon of a file Lookr cleans when it has no picture. */
function familyOf(a: Analysis): keyof typeof FAMILY_ICONS {
  if (a.media !== 'document') return a.media;
  return a.format === 'xlsx' ? 'spreadsheet' : a.format === 'pptx' ? 'presentation' : 'document';
}

interface CleanProps {
  item: FileItem;
  index: number;
  options: CleanOptions;
  neutral: boolean;
  busy: boolean;
  share: boolean;
  onClean: (id: string, how: How) => void;
  onRemove: (id: string) => void;
}

function CleanCard({ item, index, options, neutral, busy, share, onClean, onRemove }: CleanProps) {
  const [open, setOpen] = useState(false);
  const a = item.analysis!;
  const p = plan(a, options);
  const out = currentOutput(item, options);
  const removeCount = [...p.decisions.values()].filter((d) => d === 'remove').length;
  const keepCount = a.fields.length - removeCount;
  const all: Array<WarningCode | 'stealth-pixels'> = [...a.warnings, ...(item.stealth ? (['stealth-pixels'] as const) : [])];
  // After cleaning, warnings about what was removed are no longer true.
  const warnings = out && out.result.changed && !out.checking ? all.filter((w) => LASTING.has(w) || out.after?.warnings.includes(w as WarningCode)) : all;
  const name = outputName(item.name, a, index, neutral, out?.result.changed ?? !p.unchanged);
  const how: How = share ? 'share' : 'download';

  // Once cleaned, the chips still say what the original revealed, in a neutral color (see styles.css).
  return (
    <li class={out?.result.changed && !out.checking ? 'card cleaned' : 'card'}>
      <div class="card-head">
        <CardPreview item={item} family={familyOf(a)} />
        <div class="card-title">
          <h3 title={item.name}>
            <FileName name={item.name} />
          </h3>
          <p class="meta">
            <Facts items={[formatLabel(a), a.width && a.height ? size(a) : '', formatSize(a.size), t.file.found(a.fields.length)]} />
          </p>
        </div>
        <RemoveButton item={item} onRemove={onRemove} />
        <ChipList chips={chipsFor(item, a, all)} />
      </div>

      <SecretsList fields={a.fields} stealth={item.stealth} />
      {/* Keys or paths written in the document itself: cleaning the metadata does not touch them. */}
      <SecretsList fields={[]} content={a.content} title={t.sections.contentKept} note={t.sections.contentKeptNote} />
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

      {out && <Result item={item} out={out} name={name} neutral={neutral} onSave={(h) => onClean(item.id, h)} />}

      <div class="card-actions">
        {!out && (
          <button type="button" class={p.unchanged ? 'btn main-action' : 'btn primary main-action'} disabled={busy} onClick={() => onClean(item.id, how)}>
            {how === 'share' ? <IconShare size={18} /> : <IconDownload size={18} />}
            {p.unchanged ? t.file.downloadOriginal : how === 'share' ? t.file.cleanShare : t.file.clean}
          </button>
        )}
        <button type="button" class="btn ghost" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? t.file.hideDetails : t.file.details}
          <IconChevron size={16} />
        </button>
      </div>

      {open && <Inspector fields={a.fields} decisions={p.decisions} location={a.location} c2pa={a.c2pa} aiLabel={p.aiLabel} stealth={item.stealth} content={a.content} />}
    </li>
  );
}

// ---------- files that are only inspected ----------

function tipFor(i: Inspection): string {
  const id = i.type.id;
  const tips = t.inspect.tips;
  if (/^(docx|xlsx|pptx|doc|xls|ppt)$/.test(id)) return tips.office;
  if (/^od[tspg]$/.test(id)) return tips.odf;
  if (id === 'pdf') return tips.pdf;
  switch (i.type.family) {
    case 'audio':
      return tips.audio;
    case 'video':
      return tips.video;
    case 'archive':
      return tips.archive;
    case 'image':
      return tips.image;
    case 'text':
      return tips.text;
    case 'program':
      return tips.program;
    case 'email':
      return tips.email;
    default:
      return tips.other;
  }
}

function inspectChips(i: Inspection): Chip[] {
  const chips: Chip[] = [{ tone: 'muted', icon: IconInfo, text: t.chips.readOnly }];
  if (i.warnings.includes('disguised-program') || i.warnings.includes('misleading-name')) chips.push({ tone: 'danger', icon: IconAlert, text: t.chips.danger });
  const secrets = seriousCount(i.fields, i.content.flatMap((c) => c.secrets));
  if (secrets) chips.push({ tone: 'danger', icon: IconKey, text: t.chips.secrets(secrets) });
  if (i.location || i.fields.some((f) => f.kind === 'location')) chips.push({ tone: 'warn', icon: IconPin, text: t.chips.location });
  if (i.fields.some((f) => f.kind === 'author')) chips.push({ tone: 'warn', icon: IconUser, text: t.chips.author });
  if (i.ai.detected) chips.push({ tone: 'ai', icon: IconSparkle, text: t.chips.ai(i.ai.tools[0]) });
  if (i.fields.some((f) => f.kind === 'hidden')) chips.push({ tone: 'warn', icon: IconEyeOff, text: t.chips.hidden });
  return chips;
}

/** The name of a type, translated when it is a description rather than a format ("Text"). */
function typeName(type: FileType): string {
  return type.id in t.typeNames ? t.typeNames[type.id as keyof typeof t.typeNames] : type.name;
}

/** "Documento: PDF"; just "Texto" for plain text, whose family says it all. */
function typeLabel(type: FileType): string {
  const name = typeName(type);
  return name ? `${t.families[type.family]}: ${name}` : t.families[type.family];
}

function InspectCard({ item, onRemove }: { item: FileItem; onRemove: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const i = item.inspection!;
  const personal = i.fields.filter((f) => f.kind !== 'technical');
  // The note at the top already says when the whole file is encrypted.
  const warnings = i.warnings.filter((w) => !(w === 'runnable' && i.warnings.includes('disguised-program')) && !(w === 'encrypted' && item.inspectReason === 'encrypted'));
  const found = personal.length > 0 || i.content.length > 0 || warnings.some((w) => WARNING_TONE[w] === 'danger' || WARNING_TONE[w] === 'warn');
  const note = item.inspectReason ? { damaged: t.inspect.damaged, incomplete: t.inspect.incomplete, 'too-big': t.inspect.tooBig, encrypted: t.inspect.encrypted, signed: t.inspect.signed }[item.inspectReason] : t.inspect.readOnly;
  return (
    <li class="card inspect">
      <div class="card-head">
        <CardPreview item={item} family={i.type.family} />
        <div class="card-title">
          <h3 title={item.name}>
            <FileName name={item.name} />
          </h3>
          <p class="meta">
            {i.size === 0 ? t.inspect.empty : typeLabel(i.type)}
            {i.claimed && ` (${t.inspect.claimed(typeName(i.claimed) || t.families[i.claimed.family].toLowerCase())})`}
            {i.size > 0 && <Facts lead items={[formatSize(i.size), i.fields.length > 0 ? t.file.found(i.fields.length) : '']} />}
          </p>
        </div>
        <RemoveButton item={item} onRemove={onRemove} />
        <ChipList chips={inspectChips(i)} />
      </div>

      <p class="status-note">{note}</p>
      <SecretsList fields={i.fields} content={i.content} />
      <Warnings codes={warnings} />
      {/* An encrypted file was not read whole: "nothing found" would not be true. */}
      {!found && !hasSerious(i.fields, i.content) && item.inspectReason !== 'encrypted' && <p class="empty">{t.inspect.nothing}</p>}
      {(found || item.inspectReason) && (
        <p class="tip">
          <strong>{t.inspect.howTo}:</strong> {tipFor(i)}
        </p>
      )}

      {(i.fields.length > 0 || i.content.length > 0) && (
        <div class="card-actions">
          <button type="button" class="btn ghost" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? t.file.hideDetails : t.file.details}
            <IconChevron size={16} />
          </button>
        </div>
      )}

      {open && <Inspector fields={i.fields} location={i.location} content={i.content} />}
    </li>
  );
}

// ---------- any card ----------

interface Props {
  item: FileItem;
  /** Position of the file in the list, from 1: numbers neutral names. */
  index: number;
  options: CleanOptions;
  neutral: boolean;
  busy: boolean;
  /** Share (a phone) or download (a computer) as the main action. */
  share: boolean;
  onClean: (id: string, how: How) => void;
  onRemove: (id: string) => void;
}

export function FileCard(props: Props) {
  const { item, onRemove } = props;
  if (item.status === 'ready' && item.analysis) return <CleanCard {...props} />;
  if (item.status === 'ready' && item.inspection) return <InspectCard item={item} onRemove={onRemove} />;
  return (
    <li class={`card ${item.status}`}>
      <div class="card-head">
        <div class="thumb-box placeholder" />
        <div class="card-title">
          <h3 title={item.name}>{item.name}</h3>
          <p class="meta">{item.status === 'reading' ? t.file.reading : t.file.errors.unknown}</p>
        </div>
        <RemoveButton item={item} onRemove={onRemove} />
      </div>
    </li>
  );
}
