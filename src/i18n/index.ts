// The interface language: the one chosen before on this device, else the browser's (Spanish for any
// Spanish locale, English for everything else). `t` is a live binding: after `setLang`, components
// read the new strings on their next render.

import { en } from './en';
import { es, type Strings } from './es';

export type { Strings } from './es';

export const LANGS = { es, en } satisfies Record<string, Strings>;
export type Lang = keyof typeof LANGS;

const KEY = 'lookr-lang';

function stored(): Lang | undefined {
  try {
    const v = localStorage.getItem(KEY);
    return v && v in LANGS ? (v as Lang) : undefined;
  } catch {
    return undefined;
  }
}

/** The language of the browser, from the list of languages the person prefers. */
export function browserLang(): Lang {
  const list = typeof navigator === 'undefined' ? [] : navigator.languages?.length ? navigator.languages : [navigator.language];
  for (const l of list) {
    const code = l?.toLowerCase().split('-')[0];
    if (code && code in LANGS) return code as Lang;
  }
  return 'en';
}

export let lang: Lang = stored() ?? browserLang();
export let t: Strings = LANGS[lang];

/** A size in bytes, with the decimal mark of the interface language ("2,6 KB" in Spanish). */
export function formatSize(n: number): string {
  const num = (v: number, digits: number) => v.toLocaleString(lang, { minimumFractionDigits: digits, maximumFractionDigits: digits });
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${num(n / 1024, n < 10 * 1024 ? 1 : 0)} KB`;
  return `${num(n / 1024 / 1024, 1)} MB`;
}

/** Changes the language; `remember` keeps the choice on this device. */
export function setLang(next: Lang, remember = true): void {
  lang = next;
  t = LANGS[next];
  if (remember) {
    try {
      localStorage.setItem(KEY, next);
    } catch {
      // Private mode: the choice lasts until the page is closed.
    }
  }
  applyDocument();
}

/** The page's own language, title and description follow the interface. */
export function applyDocument(): void {
  if (typeof document === 'undefined') return;
  document.documentElement.lang = lang;
  document.title = t.app.title;
  document.querySelector('meta[name="description"]')?.setAttribute('content', t.app.description);
}
