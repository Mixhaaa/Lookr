import { REMOVABLE_KINDS, type CleanOptions, type Kind, type PresetId } from '../core';
import { t } from '../i18n';
import { KIND_ICONS } from './labels';

const IDS: PresetId[] = ['privacy', 'location', 'prompt', 'everything', 'custom'];

interface Props {
  preset: PresetId;
  onPreset: (id: PresetId) => void;
  custom: CleanOptions;
  onCustom: (o: CleanOptions) => void;
  neutral: boolean;
  onNeutral: (on: boolean) => void;
}

export function PresetPicker({ preset, onPreset, custom, onCustom, neutral, onNeutral }: Props) {
  const toggle = (k: Kind, on: boolean) => {
    const remove = on ? [...custom.remove, k] : custom.remove.filter((x) => x !== k);
    onCustom({ ...custom, remove: REMOVABLE_KINDS.filter((x) => remove.includes(x)) });
  };
  return (
    <section class="presets" aria-labelledby="presets-title">
      <h2 id="presets-title">{t.presets.title}</h2>
      <div class="segmented" role="radiogroup" aria-labelledby="presets-title">
        {IDS.map((id) => (
          <label key={id} class={preset === id ? 'seg on' : 'seg'}>
            <input type="radio" name="preset" value={id} checked={preset === id} onChange={() => onPreset(id)} />
            <span>{t.presets[id].name}</span>
            {id === 'privacy' && <span class="seg-badge">{t.presets.privacy.badge}</span>}
          </label>
        ))}
      </div>
      <p class="preset-desc">{t.presets[preset].desc}</p>
      {preset === 'custom' && (
        <div class="kinds">
          {REMOVABLE_KINDS.map((k) => {
            const Icon = KIND_ICONS[k];
            return (
              <label key={k} class="kind-check">
                <input type="checkbox" checked={custom.remove.includes(k)} onChange={(e) => toggle(k, (e.currentTarget as HTMLInputElement).checked)} />
                <Icon size={18} />
                <span>
                  <b>{t.kinds[k].name}</b>
                  <small>{t.kinds[k].desc}</small>
                </span>
              </label>
            );
          })}
          <label class="kind-check wide">
            <input
              type="checkbox"
              checked={custom.removeSensitive}
              onChange={(e) => onCustom({ ...custom, removeSensitive: (e.currentTarget as HTMLInputElement).checked })}
            />
            <span>{t.presets.sensitive}</span>
          </label>
        </div>
      )}
      <label class="check-line">
        <input type="checkbox" checked={neutral} onChange={(e) => onNeutral((e.currentTarget as HTMLInputElement).checked)} />
        <span>
          <b>{t.presets.names}</b>
          <small>{t.presets.namesHint(`${t.names.image}-1.jpg`)}</small>
        </span>
      </label>
    </section>
  );
}
