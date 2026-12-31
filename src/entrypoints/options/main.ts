import { mount } from 'svelte';
import Options from './Options.svelte';
import '@/ui/theme.css';
import { applyTheme } from '@/lib/theme';

void (async () => {
  try {
    const stored = await chrome.storage.local.get('settings');
    const theme = (stored['settings'] as { theme?: string } | undefined)?.theme;
    applyTheme(theme);
  } catch {
    /* storage unavailable; default to system theme */
  }
})();

const app = mount(Options, { target: document.getElementById('app')! });

export default app;