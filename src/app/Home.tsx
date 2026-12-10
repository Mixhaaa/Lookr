// The page before any file is chosen: what Lookr does, shown on a real example, how it works and why
// it is private.

import { t } from '../i18n';
import { DropZone } from './DropZone';
import { EXAMPLE_PHOTO, EXAMPLES, type Example } from './examples';
import { IconCheck, IconCode, IconLock, IconPin, IconScan, IconWifiOff } from './icons';
import { KIND_ICONS } from './labels';

const REPO_URL: string | undefined = import.meta.env.VITE_REPO_URL || undefined;

function XRay({ onTry }: { onTry: () => void }) {
  return (
    <figure class="xray" aria-labelledby="xray-title">
      <div class="xray-photo">
        <img src={EXAMPLE_PHOTO} alt="" width={640} height={480} decoding="async" />
        <span class="xray-scan" aria-hidden="true" />
        <span class="xray-pin" aria-hidden="true">
          <IconPin size={18} />
        </span>
        <span class="xray-file">{t.preview.file}</span>
      </div>
      <figcaption>
        <p class="eyebrow">
          <IconScan size={16} />
          {t.preview.label}
        </p>
        <h2 id="xray-title" class="xray-title">
          {t.preview.found}
        </h2>
        <ul class="xray-list">
          {t.preview.items.map((it) => {
            const Icon = KIND_ICONS[it.kind];
            return (
              <li key={it.kind}>
                <span class="xray-icon">
                  <Icon size={16} />
                </span>
                <span>
                  <b>{t.kinds[it.kind].name}</b>
                  <span class="xray-value">{it.text}</span>
                </span>
              </li>
            );
          })}
        </ul>
        <p class="xray-after">
          <IconCheck size={16} />
          {t.preview.after}
        </p>
        <button type="button" class="btn" onClick={onTry}>
          {t.preview.try}
        </button>
      </figcaption>
    </figure>
  );
}

export function Home({ onFiles, onExample }: { onFiles: (files: File[]) => void; onExample: (ex: Example) => void }) {
  const PROOF_ICONS = [IconLock, IconWifiOff, IconCode];
  return (
    <>
      <section class="hero">
        <div class="hero-text">
          <h1>{t.app.tagline}</h1>
          <p class="lead">{t.app.intro}</p>
          <DropZone onFiles={onFiles} />
          <div class="examples">
            <span>{t.drop.examples}</span>
            <div class="example-buttons">
              {EXAMPLES.map((ex) => (
                <button key={ex.id} type="button" class="btn ghost small" onClick={() => onExample(ex)}>
                  {t.examples[ex.id]}
                </button>
              ))}
            </div>
          </div>
        </div>
        <XRay onTry={() => onExample(EXAMPLES[0])} />
      </section>

      <section class="how" aria-labelledby="how-title">
        <h2 id="how-title">{t.how.title}</h2>
        <ol class="steps">
          {t.how.steps.map((s, i) => (
            <li key={s.title}>
              <span class="step-n" aria-hidden="true">
                {i + 1}
              </span>
              <div>
                <h3>{s.title}</h3>
                <p>{s.body}</p>
              </div>
            </li>
          ))}
        </ol>
      </section>

      <section class="proofs" aria-labelledby="privacy-title">
        <h2 id="privacy-title">{t.privacy.title}</h2>
        <ul>
          {t.privacy.points.map((p, i) => {
            const Icon = PROOF_ICONS[i];
            return (
              <li key={p.title}>
                <Icon size={20} />
                <div>
                  <h3>{p.title}</h3>
                  <p>
                    {p.body}
                    {i === 2 && REPO_URL && (
                      <>
                        {' '}
                        <a href={REPO_URL} target="_blank" rel="noopener noreferrer">
                          {t.app.source}
                        </a>
                      </>
                    )}
                  </p>
                </div>
              </li>
            );
          })}
        </ul>
      </section>
    </>
  );
}
