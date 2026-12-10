// The header's controls: theme (automatic, light, dark) and language.

import { LANGS, type Lang } from '../i18n';
import { t } from '../i18n';
import { IconGlobe, IconMonitor, IconMoon, IconSun } from './icons';
import type { ThemePref } from './theme';

const THEMES: Array<{ id: ThemePref; Icon: typeof IconSun }> = [
  { id: 'auto', Icon: IconMonitor },
  { id: 'light', Icon: IconSun },
  { id: 'dark', Icon: IconMoon },
];

export function ThemeSwitch({ value, onChange }: { value: ThemePref; onChange: (v: ThemePref) => void }) {
  return (
    <div class="theme-switch" role="radiogroup" aria-label={t.settings.theme}>
      {THEMES.map(({ id, Icon }) => (
        <label key={id} class={value === id ? 'on' : ''} title={t.settings.themes[id]}>
          <input type="radio" name="theme" value={id} checked={value === id} onChange={() => onChange(id)} aria-label={t.settings.themes[id]} />
          <Icon size={18} />
        </label>
      ))}
    </div>
  );
}

/** Shows only the language's code, to fit on a phone; the list it opens has the full names. */
export function LangSwitch({ value, onChange }: { value: Lang; onChange: (v: Lang) => void }) {
  return (
    <label class="lang-switch" title={t.settings.language}>
      <IconGlobe size={18} />
      <span aria-hidden="true">{value.toUpperCase()}</span>
      <select aria-label={t.settings.language} value={value} onChange={(e) => onChange(e.currentTarget.value as Lang)}>
        {(Object.keys(LANGS) as Lang[]).map((l) => (
          <option key={l} value={l} lang={l}>
            {LANGS[l].langName}
          </option>
        ))}
      </select>
    </label>
  );
}
