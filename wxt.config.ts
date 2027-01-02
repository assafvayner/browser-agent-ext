import { existsSync } from 'node:fs';
import { defineConfig } from 'wxt';

// Whether this build bundles the wasm runtime (opt-in packaging, D19b).
// Computed at config load: `build:local-model` copies the wasm in BEFORE
// wxt starts, so a default build sees false and a wasm build sees true.
// Build-time define instead of a runtime HEAD probe: no console resource
// errors on default builds, no network round-trip per boot.
const WASM_BUNDLED = existsSync(new URL('./public/wasm/wllama.wasm', import.meta.url));

// See https://wxt.dev/api/config.html
export default defineConfig({
  vite: () => ({
    define: { __WASM_BUNDLED__: JSON.stringify(WASM_BUNDLED) },
  }),
  srcDir: 'src',
  modules: ['@wxt-dev/module-svelte'],
  manifest: {
    name: 'Browser Agent Ext',
    description:
      'Open browser agent: chat + browser control powered by open models (Hugging Face Inference Providers, OpenRouter, or any OpenAI-compatible API).',
    // unlimitedStorage: the webfetch doc store can exceed the default 10MB
    // quota (eviction bounds it, but large docs are legitimate).
    permissions: ['sidePanel', 'storage', 'unlimitedStorage', 'tabs'],
    // MV3's default CSP forbids WebAssembly.compile (needs 'wasm-unsafe-eval',
    // not full 'unsafe-eval'). Required for the opt-in in-browser model
    // runtime (D19); inert when the feature is unused.
    content_security_policy: {
      extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'",
    },
    // DESIGN §7: keyboard shortcut to toggle the panel. suggested_key is just
    // a suggestion — the effective key is whatever the user sets at
    // chrome://extensions/shortcuts.
    commands: {
      'toggle-sidepanel': {
        // Single entry covers both platforms: Chromium converts manifest
        // "Ctrl" to Command on macOS (extensions/common/command.cc), so this
        // binds Ctrl+Shift+E on Win/Linux and Cmd+Shift+E on Mac.
        suggested_key: { default: 'Ctrl+Shift+E' },
        description: 'Toggle the Browser Agent Ext side panel',
      },
    },
    icons: {
      '16': 'icon/16.png',
      '32': 'icon/32.png',
      '48': 'icon/48.png',
      '128': 'icon/128.png',
    },
    // Needed for CORS-free streaming to arbitrary provider endpoints (and webfetch later).
    host_permissions: ['<all_urls>'],
  },
});