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
// Env:   CHROME_BIN       override Chrome binary (default /usr/bin/google-chrome)
//        LIVE_BASE_URL    test against a real OpenAI-compatible server instead
//                          of the built-in mock, e.g.
//                          LIVE_BASE_URL=http://127.0.0.1:8080/v1 pnpm test:e2e
//                          (seeds a provider for it, asks the live model to
//                          reply "PONG", asserts the reply streams into the UI)
//
// LOCAL mode needs a wasm-carrying build: `pnpm build:local-model` first.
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
const LIVE_BASE = process.env.LIVE_BASE_URL;
// LOCAL mode: serve a GGUF from local disk (Range-capable static server, the
// way wllama's resumable downloader expects) and drive the in-browser
// inference path (M6/D19): click "Download & load", wait for wasm ready, chat.
const LOCAL_GGUF = process.env.LOCAL_GGUF;
const MODE = LOCAL_GGUF ? 'local' : LIVE_BASE ? 'live' : 'mock';

const failures = [];
function check(name, ok, detail = '') {
  if (ok) console.log(`  PASS  ${name}`);
  else {
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
    failures.push(name);
  }
}

/** Range-capable static file server: wllama downloads with ranged/resumable requests. */
function startStaticServer(rootDir) {
  const srv = http.createServer((req, res) => {
    const name = decodeURIComponent((req.url ?? '/').split('/').pop() ?? '');
    const file = path.join(rootDir, name);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404);
      res.end();
      return;
    }
    const size = fs.statSync(file).size;
    const range = req.headers.range;
    // Round-5 tests-L1: suffix ranges (bytes=-N) are ambiguous here and an
    // unsatisfiable start must be a clean 416, not silently wrong data.
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (!m || (m[1] === '' && m[2] === '')) {
        res.writeHead(416);
        res.end();
        return;
      }
      const start = m[1] ? parseInt(m[1], 10) : 0;
      if (start >= size) {
        res.writeHead(416);
        res.end();
        return;
      }
    }
    const headers = {
      'content-type': 'application/octet-stream',
      'accept-ranges': 'bytes',
      'cache-control': 'no-store',
    };
    if (range) {
      const m = /bytes=(\d*)-(\d*)/.exec(range);
      const start = m && m[1] ? parseInt(m[1], 10) : 0;
      const end = m && m[2] ? parseInt(m[2], 10) : size - 1;
      res.writeHead(206, { ...headers, 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': end - start + 1 });
      if (req.method === 'HEAD') { res.end(); return; }
      fs.createReadStream(file, { start, end }).pipe(res);
      return;
    }
    res.writeHead(200, { ...headers, 'content-length': size });
    if (req.method === 'HEAD') { res.end(); return; }
    fs.createReadStream(file).pipe(res);
  });
  // Round-5 tests-L1: ephemeral port, like the mock server — a fixed port
  // makes concurrent/parallel runs collide with EADDRINUSE.
  return new Promise((r, reject) => {
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => r(srv));
  });
}

// ---------------------------------------------------------------- mock provider
let server = null;
let mockPort = 0;
let seed = null;
let prompt = 'ping';
let expectReply = null; // null = literal MOCK_TEXT in DOM

if (MODE === 'local') {
  const ggufPath = path.resolve(LOCAL_GGUF);
  if (!fs.existsSync(ggufPath)) {
    console.error(`LOCAL_GGUF not found: ${ggufPath}`);
    process.exit(1);
  }
  server = await startStaticServer(path.dirname(ggufPath));
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}/${path.basename(ggufPath)}`;
  prompt = 'Reply with exactly one word: PONG';
  expectReply = /pong/i;
  seed = {
    providers: [],
    activeProviderId: 'local',
    lastUsedModel: {},
    targetTabIds: [],
    dangerMode: false,
    maxSteps: 50,
    theme: 'system',
    localModel: { enabled: true, url },
  };
  console.log(`Local mode: serving ${ggufPath} at ${url}`);
} else if (LIVE_BASE) {
  // Live mode: point the panel at a real OpenAI-compatible server.
  const modelsRes = await fetch(`${LIVE_BASE}/models`).catch(() => null);
  const modelsJson = modelsRes?.ok ? await modelsRes.json() : null;
  const modelId = modelsJson?.data?.[0]?.id;
  if (!modelId) {
    console.error(`Could not list models at ${LIVE_BASE}/models`);
    process.exit(1);
  }
  prompt = 'Reply with exactly one word: PONG';
  expectReply = /pong/i;
  seed = {
    providers: [
      {
        id: 'live',
        kind: 'openai-compat',
        name: 'Local live model',
        baseUrl: LIVE_BASE,
        enabled: true,
        // Deliberately keyless: local servers often run without auth.
      },
    ],
    activeProviderId: 'live',
    lastUsedModel: { live: modelId },
    targetTabIds: [],
    dangerMode: false,
    maxSteps: 50,
    theme: 'system',
  };
  console.log(`Live mode: ${modelId} at ${LIVE_BASE}`);
} else {
  server = http.createServer((req, res) => {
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
  mockPort = server.address().port;
  seed = {
    localModel: { enabled: true, url: 'http://127.0.0.1:9/never-fetched.gguf' },
    providers: [
      {
        id: 'mock',
        kind: 'openai-compat',
        name: 'Mock provider',
        baseUrl: `http://127.0.0.1:${mockPort}/v1`,
        enabled: true,
        // Deliberately keyless: openai-compat endpoints may run without auth.
      },
    ],
    activeProviderId: 'mock',
    lastUsedModel: { mock: 'mock-model' },
    targetTabIds: [],
    dangerMode: false,
    maxSteps: 50,
    theme: 'system',
  };
}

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
  args: ['--no-sandbox', '--disable-gpu', '--enable-unsafe-webgpu', '--use-angle=swiftshader'],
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
  const attachSw = async (t) => {
    const w = await t.worker().catch(() => null);
    if (!w) return false;
    w.on('error', (e) => swErrors.push(String(e)));
    w.on('console', (m) => {
      if (m.type() === 'error') swErrors.push(m.text());
    });
    return true;
  };
  // Round-5 tests-M5: MV3 workers idle-terminate and get replaced (guaranteed
  // during a multi-minute model download); attach to every worker target.
  let swAttached = await attachSw(swTarget);
  browser.on('targetcreated', (t) => {
    if (t.type() === 'service_worker') {
      void attachSw(t).then((ok) => { swAttached = swAttached || ok; });
    }
  });

  // ------------------------------------------------------- side panel as a tab
  const page = await browser.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  page.on('console', (m) => {
    if (m.type() === 'error') pageErrors.push(m.text());
  });

  await page.goto(`chrome-extension://${extId}/sidepanel.html`);

  // Seed the provider under test (mock or live).
  await page.evaluate((s) => chrome.storage.local.set({ settings: s }), seed);
  await page.reload();

  const composer = 'textarea[placeholder="Message…"]';
  await page.waitForSelector(composer, { timeout: 10000 });

  // Runtime-aware affordance check (D19b): a wasm-carrying build must show
  // Download & load once enabled; a default build must instead signal the
  // missing runtime and offer NO download affordance.
  // The build flavor is known from the mode (local = wasm build), so probe
  // nothing: wait for whichever affordance appeared and require the one the
  // mode implies. (Fetching the wasm URL here used to log a resource error
  // into the very console-error check it fed.)
  let afford = '';
  try {
    afford = await page.evaluate(async () => {
      const t0 = Date.now();
      while (Date.now() - t0 < 10000) {
        const t = document.body.innerText;
        if (t.includes('Download & load')) return 'button';
        if (t.includes('not included in this build')) return 'missing';
        await new Promise((r) => setTimeout(r, 200));
      }
      return '';
    });
  } catch {
    afford = '';
  }
  const wantAfford = MODE === 'local' ? 'button' : 'missing';
  check(
    `runtime affordance matches build flavor (want ${wantAfford})`,
    afford === wantAfford,
    `saw '${afford}'`,
  );

  if (MODE !== 'local') {
    // A keyless openai-compat provider must be usable AND say so in the UI.
    let unauthNote = true;
    try {
      await page.waitForFunction(
        () => document.body.innerText.includes('unauthenticated'),
        { timeout: 10000 },
      );
    } catch {
      unauthNote = false;
    }
    check('side panel states the keyless provider runs unauthenticated', unauthNote);
  }

  if (MODE === 'local') {
    // The wasm runtime is opt-in packaging: fail loudly (not mysteriously)
    // if the build under test lacks it.
    const wasmPresent = await page.evaluate(async () => {
      try {
        const r = await fetch(chrome.runtime.getURL('wasm/wllama.wasm'), { method: 'HEAD' });
        return r.ok;
      } catch {
        return false;
      }
    });
    check(
      'build includes the in-browser wasm runtime',
      wasmPresent,
      wasmPresent ? '' : 'run `pnpm build:local-model` before LOCAL e2e',
    );
    if (!wasmPresent) {
      await browser.close();
      server?.close();
      process.exit(1);
    }
    // Kick off the wasm load from the panel, then wait for the model to be
    // selectable (download + wasm init on CPU can take minutes).
    const clicked = await page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Download & load'),
      );
      if (!btn) return false;
      btn.click();
      return true;
    });
    check('side panel exposes Download & load for the in-browser model', clicked);
    let ready = true;
    try {
      // Round-5 tests-L6: collapsed <select> option text in innerText is
      // engine-dependent; the selected value is the stable signal.
      await page.waitForFunction(() => {
        const sel = document.querySelectorAll('select')[1];
        return Boolean(sel && sel.value === 'gguf-local' && !sel.disabled);
      }, { timeout: 600000 });
    } catch {
      ready = false;
    }
    check('in-browser model loads (download + wasm init)', ready,
      ready ? '' : 'model never became selectable within 600s');
    let backend = '';
    try {
      backend = await page.evaluate(() => {
        const chip = Array.from(document.querySelectorAll('.setupbar .chip')).find((c) =>
          /WebGPU|CPU/.test(c.textContent ?? ''),
        );
        return chip?.textContent?.trim() ?? '';
      });
    } catch {
      backend = '';
    }
    check('in-browser backend reported (WebGPU or CPU)', Boolean(backend), backend);
    if (backend) console.log(`Local mode: inference backend = ${backend}`);

    if (!ready) {
      // Round-5 tests-M7: don't burn another 420s waiting on a dead model.
      await browser.close();
      server?.close();
      process.exit(1);
    }
  }
  await page.click(composer);
  await page.type(composer, prompt);
  await page.keyboard.press('Enter');

  // The streamed reply must reach the DOM.
  const timeout = MODE === 'local' ? 420000 : LIVE_BASE ? 120000 : 20000;
  let streamed = true;
  try {
    if (expectReply) {
      // Round-5 tests-H1: the user's own bubble already contains the prompt
      // text, so body.innerText can never fail this check. Assert on the
      // assistant bubble only.
      await page.waitForFunction(
        (src) =>
          Array.from(document.querySelectorAll('.msg:not(.user) .bubble')).some((el) =>
            new RegExp(src, 'i').test(el.textContent ?? ''),
          ),
        { timeout },
        expectReply.source,
      );
    } else {
      await page.waitForFunction(
        (txt) => document.body.innerText.includes(txt),
        { timeout },
        MOCK_TEXT,
      );
    }
  } catch {
    streamed = false;
  }
  // Provenance stamp: the assistant bubble must carry the provider/model it
  // claims to have used (display-vs-runtime drift guard).
  let provOk = false;
  try {
    await page.waitForFunction(
      () =>
        Array.from(document.querySelectorAll('.msg:not(.user) .prov')).some((el) =>
          /·/.test(el.textContent ?? ''),
        ),
      { timeout: 5000 },
    );
    provOk = true;
  } catch {
    provOk = false;
  }
  check('assistant bubble carries model provenance', provOk);

  check(
    MODE === 'local'
      ? 'in-browser model streams a reply'
      : LIVE_BASE
        ? 'side panel streams a reply from the live model'
        : 'side panel streams a mock assistant reply',
    streamed,
    streamed ? '' : `no reply appeared in the DOM within ${timeout}ms`,
  );
  check('side panel page has no console/page errors', pageErrors.length === 0,
    pageErrors.join(' | '));
  check('service worker console listener attached', swAttached);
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
    if (MODE === 'local') {
      await options.waitForFunction(
        () => document.body.innerText.includes('In-browser model (experimental)'),
        { timeout: 10000 },
      );
    } else {
      const urlPart = new URL(seed.providers[0].baseUrl).host;
      await options.waitForFunction(
        (urlPart) => {
          const text = document.body.innerText;
          const hasUrl = Array.from(document.querySelectorAll('input')).some((i) =>
            i.value.includes(urlPart),
          );
          return text.includes('openai-compat') && hasUrl;
        },
        { timeout: 10000 },
        urlPart,
      );
    }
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
  server?.close();
}

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed.`);
  process.exit(1);
}
console.log('\nAll e2e checks passed.');