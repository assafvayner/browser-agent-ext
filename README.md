# Browser Agent Ext

An open browser agent for Chrome: a Gemini/Claude-style assistant with real browser
control, powered by **open models** — Hugging Face Inference Providers, OpenRouter, or
any OpenAI-compatible API (Ollama, vLLM, llama.cpp, …). No closed-source model APIs
required. All state stays local; no server, no telemetry.

**Status: M1/M2 demo.** Streaming chat + a working agent loop: page snapshots,
click/type/scroll/navigation tools on a user-designated target tab, headless `webfetch`
with context-window-safe paging, permission gate with confirmations, and the in-page
agent overlay (cursor ghost, click ripples, element highlight, active badge).

- Repository: https://github.com/assafvayner/browser-agent-ext
- Design: [`DESIGN.md`](DESIGN.md)
- Decision log: [`DECISIONS.md`](DECISIONS.md)
- HF OAuth setup: [`docs/hf-oauth-setup.md`](docs/hf-oauth-setup.md)

## Install (sideload)

1. **Build**:
   ```sh
   pnpm install
   pnpm build          # → .output/chrome-mv3/
   ```
   (or `pnpm dev` for watch mode while developing)
2. **Load in Chrome**: open `chrome://extensions`, enable **Developer mode**,
   click **Load unpacked**, select the `.output/chrome-mv3/` folder.
3. **Configure a provider** (click the extension's ⚙ or open the options page):
   - **Hugging Face**: click **Sign in with Hugging Face** (OAuth device flow —
     needs the OAuth client id; see `docs/hf-oauth-setup.md`), or paste an
     HF token (fine-grained or classic).
   - **OpenRouter**: paste your API key.
   - **Custom**: add any OpenAI-compatible endpoint (e.g. Ollama at
     `http://localhost:11434/v1`). Type the URL explicitly. The API key is
     optional for custom endpoints — local servers (llama.cpp, Ollama, vLLM)
     usually run without auth, and the UI states clearly when a provider is
     running unauthenticated. HF router and OpenRouter still require a key.
4. Pin the extension and click its toolbar icon to open the **side panel**.
   Keyboard: **Ctrl+Shift+E** (Cmd+Shift+E on macOS) toggles the side panel (suggested default; set or
   change it at `chrome://extensions/shortcuts`). Closing via the shortcut
   needs Chrome 141+ (`sidePanel.close`); on older Chrome the shortcut
   opens/focuses the panel.

## Demo walkthrough

1. Open any page you want help with (e.g. a search engine, a docs site, a shop).
2. **Reload the tab once** (so the page agent content script loads — required
   after installing for tabs that were already open).
3. In the side panel, click **"Let agent use this tab"**. You'll see the agent
   badge appear in the page's bottom-right corner — the agent's cursor ghost
   rests there while idle.
4. Pick a model (default = last used, else the first tool-capable model in the
   catalog) and ask something like:
   - *"What's on this page? Summarize the main headings."*
   - *"Search for 'chrome extensions api' and open the first result."*
   - *"Fetch https://example.com and tell me what it says."*
5. Watch the timeline: each tool call appears as a card (name, args, result).
   On the page itself, the ghost cursor glides to targets, highlights them, and
   ripples on clicks. Gated actions (e.g. closing your own tabs) ask for
   approval in the panel. **Stop** halts mid-run; the in-page badge's *stop*
   button does too.

## What works / what's next

**Works now**: streaming chat (HF/OpenRouter/custom), model catalog + smart default,
agent loop with tool calling, page snapshots with ref-id elements, click/type/select/
key/scroll/hover/wait/navigate/tabs, `webfetch` + `webfetch_read` (long documents are
paged/searched instead of flooding context), target-tab scoping, denylist, confirmations,
danger-skip mode, in-page overlay, OAuth device-code sign-in.

**Next (M3+)**: vision models (screenshot + set-of-mark), MCP servers (HF's hosted
MCP first), permission rule engine + audit log, prompt-injection hardening, Firefox.

## In-browser model (experimental, M6)

A GGUF model can run **inside the side panel** via llama.cpp compiled to
WebAssembly ([@wllama/wllama](https://github.com/ngxson/wllama)) — no backend,
no API, nothing leaves the machine. Off by default.

- Enable + set the GGUF URL in settings; the side panel then offers an
  "In-browser model" provider with a **Download & load** button (progress
  shown; ~2.5 GB for the default Qwen3-4B Q4_K_M, cached by the browser).
- The wasm runtime is opt-in packaging: default builds stay small (≈400 KB).
  To bundle it: `pnpm build:local-model`. Default-build error messages say so.
- **WebGPU acceleration on by default** (wllama offloads all layers when the
  browser has WebGPU; verified in-extension). Settings expose a CPU-only
  switch; the ready bar shows which backend is live. Closing the panel unloads
  the model.
- e2e: `LOCAL_GGUF=/path/to/model.gguf pnpm test:e2e` (needs a
  `build:local-model` build).
- `pnpm dev` (watch mode) does **not** bundle the wasm runtime; use
  `pnpm build:local-model` when developing against the in-browser model.

## Development

```sh
pnpm test        # vitest unit tests (live HF smoke test runs only if HF_TOKEN is set)
pnpm compile     # tsc --noEmit
pnpm build       # production build
pnpm test:e2e    # puppeteer e2e: real Chrome + built extension + mock provider
```

The e2e test loads `.output/chrome-mv3` into real Chrome (headless, via
puppeteer's `enableExtensions`), mocks an OpenAI-compatible SSE endpoint and
drives the side-panel UI end to end. To run it against a real local server
instead of the mock (e.g. llama.cpp / Ollama / vLLM):

```sh
LIVE_BASE_URL=http://127.0.0.1:8080/v1 pnpm test:e2e
```

It lists models from that endpoint, seeds a provider, sends a prompt through
the UI and asserts the streamed reply appears.

## License

Apache License 2.0 — see [LICENSE](LICENSE).