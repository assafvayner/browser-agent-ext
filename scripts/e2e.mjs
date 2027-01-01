// End-to-end smoke test with real Chrome (puppeteer-core + system Chrome).
//
// Loads the BUILT extension (.output/chrome-mv3, so run `pnpm build` first),
// stands up a mock OpenAI-compatible SSE endpoint, seeds settings with a
// custom provider pointed at it, and drives the side-panel UI like a user:
// type a message, press Enter, expect the streamed mock reply in the DOM.
// Also checks the options page renders the seeded provider, and that the
// keyboard-toggle command is present in the manifest.
//
// Usage: node scripts/e2e.mjs   (or: pnpm test:e2e)
// Env:   CHROME_BIN  override Chrome binary (default /usr/bin/google-chrome)
//
// Not covered here: chrome.commands keyboard dispatch (Chrome does not expose
// a programmatic trigger), the in-page overlay (needs a real target tab), and
// live provider calls (see test/chat-smoke.test.ts with HF_TOKEN).

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXT_DIR = path.join(ROOT, '.output', 'chrome-mv3');

const MOCK_TEXT = 'PONG from mock provider';
const MOCK_CHUNKS = ['PONG from ', 'mock provider'];

const failures = [];
function check(name, ok, detail = '') {
  if (ok) console.log(`  PASS  ${name}`);
  else {
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
    failures.push(name);
  }
}

// ---------------------------------------------------------------- mock provider
const server = http.createServer((req, res) => {
  // The model picker fetches GET <baseUrl>/models; a 404 there clears the
  // selection and gates sending ("List models failed").
  if (req.method === 'GET' && req.url.endsWith('/models')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-model', object: 'model' }] }));
    return;
  }
  if (req.method === 'POST' && req.url.endsWith('/chat/completions')) {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      for (const chunk of MOCK_CHUNKS) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: chunk } }] })}\n\n`);
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
    return;
  }
  res.writeHead(404);
  res.end();
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const mockPort = server.address().port;

// ---------------------------------------------------------------- launch Chrome
if (!fs.existsSync(EXT_DIR)) {
  console.error('No .output/chrome-mv3 — run `pnpm build` first.');
  process.exit(1);
}

// NB: `enableExtensions` (not raw --load-extension args) is the supported
// puppeteer route; plain flags silently load nothing on current Chrome.
const browser = await puppeteer.launch({
  executablePath: process.env.CHROME_BIN ?? '/usr/bin/google-chrome',
  headless: true,
  enableExtensions: [EXT_DIR],
  args: ['--no-sandbox', '--disable-gpu'],
});

try {
  // Service worker: proves the manifest + background script load cleanly.
  const swTarget = await browser.waitForTarget(
    (t) => t.type() === 'service_worker' && t.url().includes('chrome-extension://'),
    { timeout: 20000 },
  );
  const extId = new URL(swTarget.url()).host;
  check('extension loads (service worker started)', true);

  const swErrors = [];
  const worker = await swTarget.worker().catch(() => null);
  worker?.on('error', (e) => swErrors.push(String(e)));
  worker?.on('console', (msg) => {
    if (msg.type() === 'error') swErrors.push(msg.text());
  });

  // ------------------------------------------------------- side panel as a tab
  const page = await browser.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  page.on('console', (m) => {
    if (m.type() === 'error') pageErrors.push(m.text());
  });

  await page.goto(`chrome-extension://${extId}/sidepanel.html`);

  // Seed a custom provider pointed at the mock SSE endpoint.
  await page.evaluate(
    (s) => chrome.storage.local.set({ settings: s }),
    {
      providers: [
        {
          id: 'mock',
          kind: 'openai-compat',
          name: 'Mock provider',
          baseUrl: `http://127.0.0.1:${mockPort}/v1`,
          enabled: true,
          // The panel gates custom providers behind a credential; the mock
          // server ignores whatever value this is.
          apiKey: 'mock-key',
        },
      ],
      activeProviderId: 'mock',
      lastUsedModel: { mock: 'mock-model' },
      targetTabIds: [],
      dangerMode: false,
      maxSteps: 50,
      theme: 'system',
    },
  );
  await page.reload();

  const composer = 'textarea[placeholder="Message…"]';
  await page.waitForSelector(composer, { timeout: 10000 });
  await page.click(composer);
  await page.type(composer, 'ping');
  await page.keyboard.press('Enter');

  // The streamed mock reply must reach the DOM.
  let streamed = true;
  try {
    await page.waitForFunction(
      (txt) => document.body.innerText.includes(txt),
      { timeout: 20000 },
      MOCK_TEXT,
    );
  } catch {
    streamed = false;
  }
  check('side panel streams a mock assistant reply', streamed,
    streamed ? '' : 'mock reply never appeared in the DOM');
  check('side panel page has no console/page errors', pageErrors.length === 0,
    pageErrors.join(' | '));
  check('service worker has no console errors', swErrors.length === 0, swErrors.join(' | '));

  // ------------------------------------------------------------ options page
  const options = await browser.newPage();
  const optErrors = [];
  options.on('pageerror', (e) => optErrors.push(String(e)));
  await options.goto(`chrome-extension://${extId}/options.html`);
  // The provider name lives in an input value, not in body text; assert on
  // the rendered row type + the seeded base URL in the inputs.
  let optionsOk = false;
  try {
    await options.waitForFunction(
      (urlPart) => {
        const text = document.body.innerText;
        const hasUrl = Array.from(document.querySelectorAll('input')).some((i) =>
          i.value.includes(urlPart),
        );
        return text.includes('openai-compat') && hasUrl;
      },
      { timeout: 10000 },
      `127.0.0.1:${mockPort}`,
    );
    optionsOk = true;
  } catch {
    optionsOk = false;
  }
  check('options page renders the seeded provider', optionsOk);
  check('options page has no page errors', optErrors.length === 0, optErrors.join(' | '));

  // ------------------------------------------------------- manifest commands
  const manifest = JSON.parse(fs.readFileSync(path.join(EXT_DIR, 'manifest.json'), 'utf8'));
  check(
    'manifest declares the toggle-sidepanel command',
    Boolean(manifest.commands?.['toggle-sidepanel']?.suggested_key?.default),
    JSON.stringify(manifest.commands ?? null),
  );
} finally {
  await browser.close();
  server.close();
}

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed.`);
  process.exit(1);
}
console.log('\nAll e2e checks passed.');