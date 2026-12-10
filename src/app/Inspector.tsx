// Everything a file reveals, grouped by section and kind, with what cleaning will do to each field.

import type { ComponentChildren } from 'preact';
import { useMemo, useState } from 'preact/hooks';
import { maskSecrets, sourceTypeTerm, type Analysis, type Decisions, type Field, type Kind, type SecretMatch } from '../core';
import { t } from '../i18n';
import { C2paPanel } from './C2paPanel';
import { IconChevron, IconKey, IconPin } from './icons';
import { AI_KINDS, displayValue, fieldLabel, isSourceTypeField, KIND_ICONS, mapUrl, PRIVACY_KINDS, sortFields, whereLabel } from './labels';
import type { StealthInfo } from './stealth';
import { Thumb } from './Thumb';

const LIMIT = 280;

function FieldRow({ f, decision }: { f: Field; decision: 'remove' | 'keep' | 'add' }) {
  const [more, setMore] = useState(false);
  const label = fieldLabel(f);
  // Keys and tokens are masked on screen too, in case someone takes a screenshot.
  const value = useMemo(() => {
    const v = displayValue(f);
    return f.secrets.some((s) => s.severity !== 'low') ? maskSecrets(v) : v;
  }, [f]);
  const term = isSourceTypeField(f) ? sourceTypeTerm(f.value) : undefined;
  const long = value.length > LIMIT;
  const code = /^\s*[[{<]/.test(value);
  return (
    <li class={`field ${decision}`}>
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
      <span class={`pill ${decision}`}>{decision === 'remove' ? t.field.remove : decision === 'add' ? t.field.add : t.field.keep}</span>
    </li>
  );
}

const FIRST = 6;

function KindGroup({ kind, fields: raw, decisions, extra }: { kind: Kind; fields: Field[]; decisions: Decisions; extra?: ComponentChildren }) {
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
          <FieldRow key={f.id} f={f} decision={decisions.get(f.id) === 'remove' ? 'remove' : 'keep'} />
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

function secretRows(a: Analysis, stealth?: StealthInfo): SecretRow[] {
  const rows = new Map<string, SecretRow>();
  const add = (s: SecretMatch, where: string) => {
    const key = `${s.type}:${s.masked}`;
    const row = rows.get(key);
    if (!row) rows.set(key, { secret: s, where: [where] });
    else if (!row.where.includes(where)) row.where.push(where);
  };
  for (const f of a.fields) for (const s of f.secrets) add(s, `${fieldLabel(f)} · ${whereLabel(f)}`);
  for (const s of stealth?.secrets ?? []) add(s, t.warnings['stealth-pixels'].title);
  const order = { high: 0, medium: 1, low: 2 };
  return [...rows.values()].sort((x, y) => order[x.secret.severity] - order[y.secret.severity]);
}

export function SecretsList({ a, stealth }: { a: Analysis; stealth?: StealthInfo }) {
  const rows = secretRows(a, stealth);
  if (!rows.length) return null;
  // Rows are sorted by severity, so the first one is the worst.
  return (
    <section class={`section secrets ${rows[0].secret.severity}`}>
      <h3>
        <IconKey size={18} />
        {t.sections.secrets}
        <span class="count">{rows.length}</span>
      </h3>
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

interface Props {
  a: Analysis;
  decisions: Decisions;
  aiLabel?: string;
  stealth?: StealthInfo;
}

export function Inspector({ a, decisions, aiLabel, stealth }: Props) {
  const byKind = (k: Kind) => a.fields.filter((f) => f.kind === k);
  const privacy = PRIVACY_KINDS.filter((k) => byKind(k).length);
  const ai = AI_KINDS.filter((k) => byKind(k).length);
  const technical = byKind('technical');
  const location = a.location;

  if (!a.fields.length && !stealth) return <p class="empty">{t.file.nothing}</p>;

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

      {(ai.length > 0 || a.c2pa || aiLabel || stealth) && (
        <section class="section">
          <h3>{t.sections.ai}</h3>
          {a.c2pa && <C2paPanel c2pa={a.c2pa} removed={a.fields.some((f) => f.kind === 'c2pa' && decisions.get(f.id) === 'remove')} />}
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

      {technical.length > 0 && (
        <details class="section technical">
          <summary>
            <h3>
              {t.sections.technical}
              <span class="count">{technical.length}</span>
              <IconChevron size={16} />
            </h3>
          </summary>
          <p class="hint">{t.kinds.technical.desc}</p>
          <ul class="fields">
            {technical.map((f) => (
              <FieldRow key={f.id} f={f} decision="keep" />
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
