import type { C2paSummary } from '../core';
import { t } from '../i18n';
import { IconShield } from './icons';
import { Thumb } from './Thumb';
import { sourceTypeLabel } from './labels';

export function C2paPanel({ c2pa, removed }: { c2pa: C2paSummary; removed: boolean }) {
  // The active manifest (the last one) describes this file; earlier ones describe its sources.
  const manifests = [...c2pa.manifests].reverse();
  return (
    <div class="c2pa">
      <div class="c2pa-head">
        <IconShield size={18} />
        <strong>{t.c2pa.title}</strong>
        <span class="muted">{t.c2pa.manifests(c2pa.manifests.length)}</span>
        <span class={`pill ${removed ? 'remove' : 'keep'}`}>{removed ? t.field.remove : t.field.keep}</span>
      </div>
      {manifests.map((m, i) => (
        <dl key={m.label || i} class={i === 0 ? 'manifest active' : 'manifest'}>
          {m.title && (
            <div>
              <dt>{m.title}</dt>
            </div>
          )}
          {m.signer && (
            <div>
              <dt>{t.c2pa.signer}</dt>
              <dd>{m.signer}</dd>
            </div>
          )}
          {m.issuer && (
            <div>
              <dt>{t.c2pa.issuer}</dt>
              <dd>{m.issuer}</dd>
            </div>
          )}
          {m.generator && (
            <div>
              <dt>{t.c2pa.generator}</dt>
              <dd>{m.generator}</dd>
            </div>
          )}
          {m.actions.length > 0 && (
            <div>
              <dt>{t.c2pa.actions}</dt>
              <dd>
                <ul class="actions">
                  {m.actions.map((x, j) => (
                    <li key={j}>
                      {t.c2pa.actionNames[x.action] ?? x.action}
                      {x.digitalSourceType && <span class="tag ai">{sourceTypeLabel(x.digitalSourceType)}</span>}
                      {x.softwareAgent && <span class="muted"> · {x.softwareAgent}</span>}
                    </li>
                  ))}
                </ul>
              </dd>
            </div>
          )}
          {m.ingredients.length > 0 && (
            <div>
              <dt>{t.c2pa.ingredients}</dt>
              <dd>{m.ingredients.join(', ')}</dd>
            </div>
          )}
        </dl>
      ))}
      {c2pa.thumbnails.length > 0 && (
        <div class="c2pa-thumbs">
          {c2pa.thumbnails.slice(0, 6).map((p, i) => (
            <Thumb key={i} preview={p} alt={t.field.preview} />
          ))}
        </div>
      )}
      <p class="hint">{t.c2pa.unverified}</p>
    </div>
  );
}
