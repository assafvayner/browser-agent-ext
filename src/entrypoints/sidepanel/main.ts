import { mount } from 'svelte';
import { BUILD_ID } from '@/lib/build-info';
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

// Liveness port: the background service worker tracks panel open/closed state
// through this port so the toggle command can decide synchronously (chrome.
// sidePanel.open() rejects without a live user gesture, and any await before
// it invalidates the gesture). Disconnect when the panel unloads = closed.
console.info(`[browser-agent-ext] sidepanel mounted (build ${BUILD_ID})`);
const liveness = chrome.runtime.connect({ name: 'sidepanel-liveness' });
liveness.onDisconnect.addListener(() => {
  /* background flips its tracked flag; the panel is going away anyway */
});

export default app;