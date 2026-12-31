/**
 * Theme application (light/dark/system setting).
 * Sets the data-theme attribute on <html>; theme.css does the rest.
 */
export type Theme = 'system' | 'light' | 'dark';

export const THEMES: Theme[] = ['system', 'light', 'dark'];

export function applyTheme(theme: Theme | string | undefined): void {
  const el = document.documentElement;
  if (theme === 'light' || theme === 'dark') {
    el.dataset.theme = theme;
  } else {
    delete el.dataset.theme; // 'system' (or anything unrecognized): follow OS
  }
}

export function isTheme(v: unknown): v is Theme {
  return v === 'system' || v === 'light' || v === 'dark';
}