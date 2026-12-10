// Light, dark or the system's choice. index.html applies the saved choice before the page is painted
// (no flash); this module changes it and follows the system while the choice is "auto".

export type ThemePref = 'auto' | 'light' | 'dark';

const KEY = 'lookr-theme';
/** Color of the browser's bar for each theme (the page background). */
export const THEME_COLORS = { light: '#f6f7f9', dark: '#0b0f15' } as const;

const media = typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)') : undefined;

export function storedTheme(): ThemePref {
  try {
    const v = localStorage.getItem(KEY);
    return v === 'light' || v === 'dark' ? v : 'auto';
  } catch {
    return 'auto';
  }
}

export function resolvedTheme(pref: ThemePref): 'light' | 'dark' {
  return pref === 'auto' ? (media?.matches ? 'dark' : 'light') : pref;
}

export function applyTheme(pref: ThemePref): void {
  const theme = resolvedTheme(pref);
  document.documentElement.dataset.theme = theme;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', THEME_COLORS[theme]);
}

export function setTheme(pref: ThemePref): void {
  try {
    if (pref === 'auto') localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, pref);
  } catch {
    // Private mode: the choice lasts until the page is closed.
  }
  applyTheme(pref);
}

/** Calls `fn` when the system switches between light and dark. */
export function onSystemTheme(fn: () => void): () => void {
  media?.addEventListener('change', fn);
  return () => media?.removeEventListener('change', fn);
}
