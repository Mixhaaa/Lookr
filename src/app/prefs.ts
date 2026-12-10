// Choices kept on this device between visits (the cleaning mode, neutral names). Nothing else is stored.

export function loadPref<T>(key: string, fallback: T, valid: (v: unknown) => v is T): T {
  try {
    const raw = localStorage.getItem(`lookr-${key}`);
    if (raw === null) return fallback;
    const v: unknown = JSON.parse(raw);
    return valid(v) ? v : fallback;
  } catch {
    return fallback;
  }
}

export function savePref(key: string, value: unknown): void {
  try {
    localStorage.setItem(`lookr-${key}`, JSON.stringify(value));
  } catch {
    // Private mode or storage full: the choice lasts until the page is closed.
  }
}
