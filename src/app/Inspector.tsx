// Everything a file reveals, grouped by section and kind, with what cleaning will do to each field.
// For files Lookr only inspects there is nothing to decide: fields are shown without a decision.

import type { ComponentChildren } from 'preact';
import { useMemo, useState } from 'preact/hooks';
import { maskSecrets, sourceTypeTerm, type C2paSummary, type ContentFinding, type Decisions, type Field, type Kind, type SecretMatch } from '../core';
import { t } from '../i18n';
import { C2paPanel } from './C2paPanel';
import { IconChevron, IconKey, IconPin } from './icons';
import { AI_KINDS, contentWhere, displayValue, fieldLabel, isSourceTypeField, KIND_ICONS, mapUrl, PRIVACY_KINDS, sortFields, whereLabel } from './labels';
import type { StealthInfo } from './stealth';
import { Thumb } from './Thumb';

const LIMIT = 280;

type Decision = 'remove' | 'keep' | 'add';

function FieldRow({ f, decision }: { f: Field; decision?: Decision }) {
  const [more, setMore] = useState(false);
  const label = fieldLabel(f);
  // Keys and tokens are masked on screen too, in case someone takes a screenshot.
  const shown = displayValue(f);
  const value = useMemo(() => (f.secrets.some((s) => s.severity !== 'low') ? maskSecrets(shown) : shown), [f, shown]);
  const term = isSourceTypeField(f) ? sourceTypeTerm(f.value) : undefined;
  const long = value.length > LIMIT;
  const code = /^\s*[[{<]/.test(value);
  return (
    <li class={decision ? `field ${decision}` : 'field'}>
      <div class="field-name">
        <span>{label}</span>
        <span class="field-sub">
          {label !== f.key && <code>{f.key}</code>}
          {whereLabel(f)}
        </span>
      </div>
      <div class="field-value">
        <span class={code ? 'value mono' : 'value'}>{long && !more ? `${value.slice(0, LIMIT)}…` : value}</span>
        {term && term !== value && <code class="field-term">{term}</code>}
        {long && (
          <button type="button" class="link small" onClick={() => setMore(!more)}>
            {more ? t.field.less : t.field.more}
          </button>
        )}
        {f.preview && (
          <figure class="field-preview">
            <Thumb preview={f.preview} alt={t.field.preview} />
            <figcaption>{t.field.preview}</figcaption>
          </figure>
        )}
      </div>
      {decision && <span class={`pill ${decision}`}>{decision === 'remove' ? t.field.remove : decision === 'add' ? t.field.add : t.field.keep}</span>}
    </li>
  );
}

const FIRST = 6;

function KindGroup({ kind, fields: raw, decisions, extra }: { kind: Kind; fields: Field[]; decisions?: Decisions; extra?: ComponentChildren }) {
  const Icon = KIND_ICONS[kind];
  const [all, setAll] = useState(false);
  const fields = useMemo(() => sortFields(raw), [raw]);
  const shown = all || fields.length <= FIRST + 1 ? fields : fields.slice(0, FIRST);
  if (!fields.length) return null;
  return (
    <div class="kind-group">
      <h4>
        <Icon size={16} />
        {t.kinds[kind].name}
        <span class="count">{fields.length}</span>
        {extra}
      </h4>
      <ul class="fields">
        {shown.map((f) => (
          <FieldRow key={f.id} f={f} decision={decisions ? (decisions.get(f.id) === 'remove' ? 'remove' : 'keep') : undefined} />
        ))}
      </ul>
      {shown.length < fields.length && (
        <button type="button" class="link small more-fields" onClick={() => setAll(true)}>
          {t.field.moreFields(fields.length - shown.length)}
        </button>
      )}
    </div>
  );
}

interface SecretRow {
  secret: SecretMatch;
  /** Every place the same secret was found (a key often sits in both the prompt and the workflow). */
  where: string[];
}

const ORDER = { high: 0, medium: 1, low: 2 };

function secretRows(fields: Field[], content: ContentFinding[], stealth: StealthInfo | undefined, serious: boolean): SecretRow[] {
  const rows = new Map<string, SecretRow>();
  const add = (s: SecretMatch, where: string) => {
    if (serious && s.severity === 'low') return;
    const key = `${s.type}:${s.masked}`;
    const row = rows.get(key);
    if (!row) rows.set(key, { secret: s, where: [where] });
    else if (!row.where.includes(where)) row.where.push(where);
  };
  for (const f of fields) for (const s of f.secrets) add(s, `${fieldLabel(f)} · ${whereLabel(f)}`);
  for (const c of content) for (const s of c.secrets) add(s, contentWhere(c.where));
  for (const s of stealth?.secrets ?? []) add(s, t.warnings['stealth-pixels'].title);
  return [...rows.values()].sort((x, y) => ORDER[x.secret.severity] - ORDER[y.secret.severity]);
}

interface SecretsProps {
  fields: Field[];
  content?: ContentFinding[];
  stealth?: StealthInfo;
  /** Only serious and important findings (the minor ones are in the details). */
  serious?: boolean;
  title?: string;
  /** A line under the title, when the list needs one. */
  note?: string;
}

export function SecretsList({ fields, content = [], stealth, serious = true, title = t.sections.secrets, note }: SecretsProps) {
  const rows = secretRows(fields, content, stealth, serious);
  if (!rows.length) return null;
  // Rows are sorted by severity, so the first one is the worst.
  return (
    <section class={`section secrets ${rows[0].secret.severity}`}>
      <h3>
        <IconKey size={18} />
        {title}
        <span class="count">{rows.length}</span>
      </h3>
      {note && <p class="secrets-note">{note}</p>}
      <ul class="secret-list">
        {rows.map((r, i) => (
          <li key={i} class={`secret ${r.secret.severity}`}>
            <span class={`sev ${r.secret.severity}`}>{t.severity[r.secret.severity]}</span>
            <span class="secret-type">
              {t.secretTypes[r.secret.type]}
              {r.secret.hint && <code>{r.secret.hint}</code>}
            </span>
            {/* Paths inside JSON come with escaped backslashes: show C:\Users, not C:\\Users. */}
            <code class="masked">{r.secret.masked.replace(/\\\\/g, '\\')}</code>
            <span class="secret-where">
              {r.where.map((w) => (
                <span key={w}>{w}</span>
              ))}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function hasSerious(fields: Field[], content: ContentFinding[] = [], stealth?: StealthInfo): boolean {
  return secretRows(fields, content, stealth, true).length > 0;
}

interface Props {
  fields: Field[];
  /** What cleaning does to each field; absent for files that are only inspected. */
  decisions?: Decisions;
  location?: { lat: number; lon: number };
  c2pa?: C2paSummary;
  aiLabel?: string;
  stealth?: StealthInfo;
  /** Keys, paths and addresses found in the content (cleaning keeps them). */
  content?: ContentFinding[];
}

export function Inspector({ fields, decisions, location, c2pa, aiLabel, stealth, content = [] }: Props) {
  const byKind = (k: Kind) => fields.filter((f) => f.kind === k);
  const privacy = PRIVACY_KINDS.filter((k) => byKind(k).length);
  const ai = AI_KINDS.filter((k) => byKind(k).length);
  const technical = byKind('technical');
  const readOnly = !decisions;

  if (!fields.length && !stealth && !content.length) return <p class="empty">{readOnly ? t.inspect.nothing : t.file.nothing}</p>;

  return (
    <div class="inspector">
      {privacy.length > 0 && (
        <section class="section">
          <h3>{t.sections.privacy}</h3>
          {privacy.map((k) => (
            <KindGroup
              key={k}
              kind={k}
              fields={byKind(k)}
              decisions={decisions}
              extra={
                k === 'location' && location ? (
                  <a class="map-link" href={mapUrl(location.lat, location.lon)} target="_blank" rel="noopener noreferrer" title={t.field.mapHint}>
                    <IconPin size={14} />
                    {location.lat.toFixed(5)}, {location.lon.toFixed(5)} · {t.field.map}
                  </a>
                ) : undefined
              }
            />
          ))}
        </section>
      )}

      {(ai.length > 0 || c2pa || aiLabel || stealth) && (
        <section class="section">
          <h3>{t.sections.ai}</h3>
          {c2pa && decisions && <C2paPanel c2pa={c2pa} removed={fields.some((f) => f.kind === 'c2pa' && decisions.get(f.id) === 'remove')} />}
          {ai.map((k) => (
            <KindGroup key={k} kind={k} fields={byKind(k).filter((f) => !(f.kind === 'c2pa' && f.group === 'C2PA'))} decisions={decisions} />
          ))}
          {aiLabel && (
            <ul class="fields">
              <FieldRow
                f={{ id: 'new-label', kind: 'ai-label', group: 'XMP', key: 'Iptc4xmpExt:DigitalSourceType', value: aiLabel, secrets: [] }}
                decision="add"
              />
            </ul>
          )}
          {stealth && (
            <div class="kind-group">
              <h4>{t.warnings['stealth-pixels'].title}</h4>
              <pre class="stealth">{stealth.text.slice(0, 2000)}</pre>
            </div>
          )}
        </section>
      )}

      {content.length > 0 && <SecretsList fields={[]} content={content} serious={false} title={readOnly ? t.sections.content : t.sections.contentKept} />}

      {technical.length > 0 && (
        <details class="section technical">
          <summary>
            <h3>
              {readOnly ? t.sections.technicalReadOnly : t.sections.technical}
              <span class="count">{technical.length}</span>
              <IconChevron size={16} />
            </h3>
          </summary>
          {!readOnly && <p class="hint">{t.kinds.technical.desc}</p>}
          <ul class="fields">
            {technical.map((f) => (
              <FieldRow key={f.id} f={f} decision={readOnly ? undefined : 'keep'} />
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
