/**
 * Diagnostic: load the BUILT options page bundle in jsdom with a stubbed
 * chrome.* API and report what renders / what throws.
 * Usage: node scripts/diag-options.mjs
 */
import { readFileSync, readdirSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const outDir = new URL('../.output/chrome-mv3/', import.meta.url).pathname;
const html = readFileSync(outDir + 'options.html', 'utf8');
const chunks = readdirSync(outDir + 'chunks').filter((f) => f.startsWith('options-'));
console.log('options chunk:', chunks[0]);

const dom = new JSDOM(html, { url: 'chrome-extension://abcdef/options.html' });
const { window } = dom;

// Minimal chrome API stub with instrumentation.
// SEED='{"json"}' pre-populates storage to test corrupted-settings recovery.
const storageData = process.env.SEED ? JSON.parse(process.env.SEED) : {};
const chromeStub = {
  storage: {
    local: {
      get: async (key) => {
        console.log('[stub] chrome.storage.local.get(', key, ')');
        if (process.env.THROW) throw new Error('simulated storage failure');
        const out = {};
        if (key === undefined || key === null) Object.assign(out, storageData);
        else if (Array.isArray(key)) key.forEach((k) => (out[k] = storageData[k]));
        else out[key] = storageData[key];
        return out;
      },
      set: async (obj) => {
        Object.assign(storageData, obj);
      },
    },
  },
  runtime: { getURL: (p) => 'chrome-extension://abcdef/' + p },
};

// Install globals the bundle expects (copy everything jsdom provides that node lacks).
const EXTRA = ['Text', 'TextNode', 'Comment', 'DocumentFragment', 'Document', 'SVGElement', 'ShadowRoot', 'KeyboardEvent', 'MouseEvent', 'PointerEvent', 'History', 'DOMParser', 'XMLSerializer'];
for (const k of ['window', 'document', 'location', 'HTMLElement', 'Element', 'Node', 'CustomEvent', 'Event', 'MutationObserver', 'requestAnimationFrame', 'cancelAnimationFrame', 'getComputedStyle', ...EXTRA]) {
  if (window[k] !== undefined) {
    try { globalThis[k] = window[k]; } catch { Object.defineProperty(globalThis, k, { value: window[k], configurable: true }); }
  }
}
if (window.navigator && globalThis.navigator === undefined) {
  Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true });
}
globalThis.chrome = chromeStub;

window.addEventListener('error', (e) => console.log('[window error]', e.message));
process.on('unhandledRejection', (e) => console.log('[unhandledRejection]', e));

try {
  await import(outDir + 'chunks/' + chunks[0]);
} catch (err) {
  console.log('[IMPORT THREW]', err);
  process.exit(1);
}

// Give async onMount a chance to run.
await new Promise((r) => setTimeout(r, 1500));
const body = window.document.body.innerHTML;
console.log('--- rendered body (first 500 chars) ---');
console.log(body.slice(0, 500));