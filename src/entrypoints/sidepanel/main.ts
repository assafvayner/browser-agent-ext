import { mount } from 'svelte';
import App from './App.svelte';
import '@/ui/theme.css';
import { applyTheme } from '@/lib/theme';

// Apply the saved theme immediately (before first paint of content) and keep
// it in sync when the setting changes in the options page.
void (async () => {
  try {
    const stored = await chrome.storage.local.get('settings');
    const theme = (stored['settings'] as { theme?: string } | undefined)?.theme;
    applyTheme(theme);
  } catch {
    /* storage unavailable; default to system theme */
  }
})();

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes['settings']) {
    applyTheme((changes['settings'].newValue as { theme?: string } | undefined)?.theme);
  }
});

const app = mount(App, { target: document.getElementById('app')! });

export default app;