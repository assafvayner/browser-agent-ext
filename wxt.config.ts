import { defineConfig } from 'wxt';

// See https://wxt.dev/api/config.html
export default defineConfig({
  srcDir: 'src',
  modules: ['@wxt-dev/module-svelte'],
  manifest: {
    name: 'Browser Agent Ext',
    description:
      'Open browser agent: chat + browser control powered by open models (Hugging Face Inference Providers, OpenRouter, or any OpenAI-compatible API).',
    permissions: ['sidePanel', 'storage', 'tabs'],
    // Needed for CORS-free streaming to arbitrary provider endpoints (and webfetch later).
    host_permissions: ['<all_urls>'],
  },
});