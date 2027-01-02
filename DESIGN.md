# Browser Agent Extension — Design (v2)

An open browser agent (**Chrome extension, Chrome-only for now**) that gives you a
Gemini/Claude-style chat + agent experience inside the browser, powered by **open models**
via Hugging Face Inference Providers, OpenRouter, or any OpenAI-compatible endpoint
(including localhost models and, later, in-browser inference).

Project name: `browser-agent-ext`.

Decisions from the grilling rounds are recorded in `DECISIONS.md`.

---

## 1. Goals & Non-Goals

### Goals (v1)
- Chat UI in the browser (side panel) with streaming responses.
- **In-page agent overlay**: the agent is visibly acting on the page it controls
  (cursor ghost, click ripples, element highlights, "controlling this tab" badge).
- Agent loop with tool calling: the model can read and act on web pages on the user's behalf.
- Browser control scoped to user-designated tab(s), with the ability to open/close tabs.
- Pluggable providers:
  - Hugging Face Inference Providers (router API, OpenAI-compatible) — first-class,
    including **"Sign in with Hugging Face" OAuth** (device-code / PKCE public client).
  - OpenRouter — first-class.
  - Any custom OpenAI-compatible base URL (user-typed; covers Ollama/vLLM/llama.cpp/etc.).
- **No hardcoded model list**: model picker is driven by the live provider catalog;
  default selection = last-used model if still served, else the most popular one.
- Built-in **MCP client**: remote (streamable HTTP/SSE) MCP servers contribute tools
  (HF's hosted MCP servers the primary target).
- Basic non-browser tools: `webfetch` (headless URL fetch); `websearch` later.
- "Mostly full access" execution model, plus an explicit **"dangerously skip permissions"**
  mode (off by default, type-to-confirm, always visible when on).
- Conversation persistence across sessions.

### Non-Goals (v1)
- Permission-rule DSL / per-site policy engine (designed for, implemented later).
- stdio MCP servers (needs a native-messaging helper — transport kept pluggable, built later).
- Localhost model *detection* (user always types the endpoint URL explicitly).
- In-browser inference (WebLLM / transformers.js) — architecture leaves room for it.
- Firefox / other browsers (Chrome-only build in v1; WXT keeps this a flag away later).
- Autonomous background tasks / scheduled agents.
- Publishing to the Chrome Web Store (sideload-first; layout stays store-compatible).

---

## 2. Architecture Overview

```
┌────────────────────────────── Chrome ───────────────────────────────────┐
│                                                                        │
│  ┌──────────────┐   messages    ┌─────────────────────┐                │
│  │ Side Panel UI │◄────────────►│ Service Worker (bg) │                │
│  │ (Svelte chat) │              │ "Browser Tool Host"  │                │
│  │ Agent loop    │              │ - tab management     │                │
│  │ provider calls│              │ - scripting/capture  │                │
│  │ MCP clients   │              │ - webfetch           │                │
│  └──────────────┘              └─────────┬───────────┘                │
│         │                                │ chrome.scripting           │
│         │                                ▼                            │
│         │                      ┌─────────────────────┐                │
│         │                      │ Content Scripts      │                │
│         │                      │ (per target tab)     │                │
│         │                      │ - DOM snapshot      │                │
│         │                      │ - click/type/scroll │                │
│         │                      │ - agent overlay     │                │
│         │                      │   (cursor ghost etc)│                │
│         │                      └─────────────────────┘                │
└────────────────────────────────────────────────────────────────────────┘
                 │ OpenAI-compatible HTTPS (chat/completions, SSE)
                 ▼
   HF Inference Providers │ OpenRouter │ localhost (Ollama/vLLM, user-typed URL)
   + MCP servers (streamable HTTP)          future: WebGPU in-panel
```

### Key decision: where the agent loop lives
**In the side panel page**, not the service worker.

Rationale:
- MV3 service workers are killed after ~30s idle; a long-running agent loop (10+ tool
  iterations, each with a multi-second LLM call) would die mid-flight. Workarounds
  (keepalive pings, alarms) are fragile and Chrome is tightening this further.
- Extension pages (side panel, options) are exempt from the SW lifetime problem and,
  with declared `host_permissions`, are exempt from CORS — so direct `fetch()` streaming
  to HF/OpenRouter from the panel works fine.
- The side panel lives exactly as long as the user is chatting with the agent — which is
  the natural lifetime of an interactive session.
- The service worker becomes a thin **browser-tool host**: it owns the stateless,
  request/response chrome APIs (`chrome.tabs`, `chrome.scripting`, `chrome.webNavigation`,
  screenshots, `webfetch`) and forwards calls from the panel. If the SW dies, it restarts
  cleanly — no in-flight state.

Consequence: if the user closes the side panel mid-task, the run pauses (state is
persisted; reopening resumes). Acceptable for v1; a future "keep running in background"
mode can use an offscreen document + notifications.

### Stack
- **TypeScript** throughout.
- **WXT** (wxt.dev): Vite-based, file-based entrypoints, HMR. Chrome-only build target
  in v1 (WXT keeps Firefox support a build-flag away if ever needed).
- **Svelte** (via `@wxt-dev/svelte`) for side panel + options UI.
- **Zod** schemas shared between agent tool definitions, the message protocol, and
  provider request/response validation.
- **vitest** for unit tests; **Playwright** (D10's named tool; implemented with
  puppeteer-core — same intent: built extension in real Chrome + fake LLM,
  see `scripts/e2e.mjs`) (with the built extension loaded, fake LLM
  provider) for E2E from M2 onward.

---

## 3. LLM Provider Layer

Single interface, one adapter per provider family:

```ts
interface LlmProvider {
  id: string;
  listModels(): Promise<ModelInfo[]>;            // where discoverable
  chat(req: ChatRequest): AsyncStream<ChatEvent>; // SSE / streaming chunks
  supportsTools(model: string): boolean;          // capability registry
  supportsVision(model: string): boolean;
}
```

Adapters:
1. **Hugging Face** — `https://router.huggingface.co/v1/chat/completions`,
   `Authorization: Bearer <token>`. OpenAI-compatible; tool calling supported by the
   router for tool-capable models. Model catalog via `GET /v1/models` with capability
   flags (`supports-toolcalling`, input modalities).
2. **OpenRouter** — `https://openrouter.ai/api/v1`, same OpenAI-compatible surface;
   rich model metadata endpoint; per-model tool-support flags.
3. **Custom (OpenAI-compatible)** — user supplies `{ name, baseUrl, apiKey?, models[] }`.
   This single adapter covers: **Ollama** (`http://localhost:11434/v1`), vLLM,
   llama.cpp server, LM Studio, Jan, etc. **No localhost auto-detection** — the user
   always types the URL explicitly. `http://` localhost endpoints need matching
   `host_permissions` entries (`http://localhost/*` is fine, no store friction).
4. **Future: in-browser** — a `WebGpuProvider` running WebLLM or transformers.js inside
   the side panel context. Same interface; only transport differs.

### Model selection (no hardcoded model names)

The picker is driven entirely by the **live provider catalog** (`GET /v1/models`,
refreshed on open + on demand). No bundled/hardcoded model list:

- **Default selection**: the **last-used model**, if it still appears in the catalog;
  otherwise fall back to the **most popular** model in the catalog (provider popularity
  signal where available — e.g. router trending/usage — else first tool-capable chat
  model, deterministic order).
- Picker groups by provider, shows capability badges (tools / vision / context) from
  catalog flags, and remembers per-provider last-used.
- Models that disappear between sessions simply don't appear; the run falls back per the
  rule above with a one-line note in the panel ("Ergo is no longer served — switched to X").
- Dev/testing default during development: `amazon/ergo-1.0` (Ergo) — via last-used
  memory, not code.

### "Sign in with Hugging Face" (OAuth)

First-class auth path so users don't have to paste tokens:
- Register a **public OAuth app** on huggingface.co (no client secret — HF's authorization
  server supports public clients via PKCE and device code). We register one app and ship
  its **client id** in the build (configurable in settings for power users); registration
  steps documented in `docs/hf-oauth-setup.md`.
- **Device code flow**: extension displays a `{user_code}` + URL; user
  approves in a browser tab; extension polls the token endpoint. No redirect URI to
  register, no OS scheme handler, works from extension pages. Fallback: auth-code + PKCE
  if the needed scopes aren't available on the device flow.
- Scopes: `openid profile` + inference-provider access (fine-grained token semantics per
  HF docs — verify exact scope names in M0).
- Token used as `Authorization: Bearer` for router calls; stored in `chrome.storage.local`;
  expiry/refresh surfaced in settings.
- Pasting a classic/fine-grained HF token remains supported as an escape hatch.

### Capability & fallback details
- **Capability matrix**: per (provider, model): tool-calling support, vision support,
  context length. From provider metadata where available, manually overridable.
- **Non-tool-calling fallback**: system-prompt-enforced JSON protocol
  (`{thought, action}`) with schema-validated parse + repair-retry loop, so weaker/smaller
  open models degrade gracefully instead of being excluded.
- **Streaming**: one shared SSE parser (all adapters are OpenAI-compatible).
- **Keys/tokens**: `chrome.storage.local` (UI warns it's unencrypted); optional
  `storage.sync` opt-in.

---

## 4. Agent Loop

Standard tool-calling agent loop, running in the side panel:

```
run(session, userMessage):
  messages.push(userMessage)
  loop (maxSteps=50 default, configurable):
    response = provider.chat(messages, tools=toolSchemas)
    if response.toolCalls:
      for call in toolCalls:
        result = permissionGate.check(call)          // v1: mostly-allow
        result ??= toolRegistry.execute(call, targetTab)
        messages.push(toolResult(call.id, result))
      continue
    else:
      emit assistant message; done
```

- Every step (thought, tool call, result, error) streams into the UI as a timeline,
  not hidden. User can **pause**, **stop**, and **undo last action** (where feasible).
- Runs checkpointed to storage after each step (resume after panel close / crash).
- Per-run budget guard: max steps, max tokens (soft), max wall-clock, kill switch button.
- System prompt assembled from: (a) base agent prompt, (b) user custom instructions,
  (c) target-tab context summary, (d) permission policy summary (v1 stub).

---

## 5. Browser Control Tools (the agent's hands)

Implemented as content-script commands dispatched by the service worker via
`chrome.scripting`, plus native chrome APIs. Initial toolset:

| Tool | Description |
|---|---|
| `list_tabs` | Enumerate open tabs (title, url, focused). |
| `focus_tab` / `open_tab` / `close_tab` | Tab lifecycle. |
| `navigate` | Navigate target tab to URL (policy-checked domain). |
| `get_page_snapshot` | Structured representation of the page (see below). |
| `click` | Click element by snapshot ref id. |
| `type_text` | Type into element (with `submit` flag for forms). |
| `select_option` | Dropdowns. |
| `press_key` | Keyboard events (Enter/Tab/Escape/shortcuts). |
| `scroll` | Scroll page or element into view. |
| `hover` | Hover (menus, tooltips). |
| `wait_for` | Wait for selector / text / navigation settle. |
| `screenshot` | `chrome.tabs.captureVisibleTab` — for vision models. |
| `read_selection` | User's current text selection as context. |
| `webfetch` | Fetch a URL from the **background** (full host-permission CORS bypass): readability extraction to markdown for HTML, raw text otherwise; size cap (~2 MB), timeout, binary rejected. **Context-window-safe by design** (see below). |
| `webfetch_read` | Page through / search a previously fetched document: `{ fetchId, offset, limitChars }` or `{ fetchId, query }` (keyword scan returning matching excerpts with offsets). The agent reads long content in slices instead of dumping it into context. |
| `websearch` | *(Punted)* Deferred until needed; provider TBD. Not in v1 toolset. |
| `mcp__<server>__<tool>` | Tools proxied from connected MCP servers (see §8a). Namespaced; schemas from `tools/list`. |
| `execute_script` | **Escalated tool**: arbitrary JS in page. Off by default even in "mostly full access"; per-call confirm in v1. |

### Page representation
The core quality lever. Two complementary extractors:

1. **Interactive-element snapshot** (default, cheap): injected script walks the DOM and
   builds a flat list of interactive/landmark elements (buttons, links, inputs, headings,
   ARIA roles) with: stable ref id, role, accessible name, text, bbox, visibility,
   ancestry breadcrumbs ("in the search bar at top"). The browser-use /
   operator-style approach; works with text-only models. Bboxes double as coordinates
   for the in-page overlay (§7).
2. **Accessibility-tree mode**: richer extraction used when snapshot #1 is ambiguous
   or the model prefers it. We deliberately avoid `chrome.debugger`/CDP in v1 — the
   "is debugging this browser" infobar is user-hostile. Revisit only if insufficient.
3. **Screenshot + set-of-mark** (optional): for vision-capable models, overlay numbered
   markers on interactive elements and send the annotated screenshot; model clicks by
   marker number. Hybrid: model chooses tree or pixels per step.

Element identity strategy: ref ids assigned per-snapshot; snapshot refreshed between
actions (cheap re-walk) so ids never go stale across navigations. Actions resolve
ref → live element at execution time with a freshness check (element still in DOM,
position bucket unchanged) to avoid clicking the wrong thing after layout shift.

### webfetch context-window protection

Long pages must not flood the context. `webfetch` returns only:
- metadata (final URL, title, content-type, total chars),
- a **capped head excerpt** (~4k chars by default),
- a `fetchId` handle; the full document lives in run storage (bounded, evictable).

The agent then uses `webfetch_read` with `offset/limitChars` (sequential paging) or
`query` (keyword scan → matching excerpts + offsets) to pull only what's relevant.
This keeps a 200KB article at a few hundred tokens of context unless the model actively
asks for more.

---

## 6. Permission & Safety Model (designed now, built incrementally)

All tool execution funnels through one chokepoint: `permissionGate.check(call)`.
v1 implements the coarse mode; later versions add rules without rearchitecting.

- **v1**: Global mode = "mostly full access":
  - Auto-allow: reads, navigation (default: all domains), clicks/typing/scrolling in
    the target tab(s).
  - Always confirm (hardcoded, non-configurable in v1): `close_tab` on non-agent tabs,
    `execute_script`, navigation away from explicitly-pinned domains if any are pinned,
    anything on a built-in denylist (`chrome://`, web store, banking-detection list TBD).
  - User designates **target tabs** (panel button: "let agent use this tab") or per-origin
    grants. Agent-opened tabs inherit its access; pre-existing tabs only if designated.
- **"Dangerously skip permissions" mode**: a global, off-by-default toggle that bypasses
  all *confirm* prompts (the denylist and target-tab scoping still apply — they define
  what the agent may touch *at all*; the toggle only removes confirmations). Gated behind
  a type-to-confirm warning ("I understand…") to enable; a persistent banner shows in the
  panel + page overlay while active; every tool call is still recorded. Default scope:
  sticky until turned off (prominently visible), with an option to make it per-run.
- **v2+ (schema reserved now)**: rules as `{ when: {tool, domain, argPattern},
  then: allow|deny|confirm }`, evaluated in order; per-site memory ("always allow
  github.com clicks"); audit log of every tool call with args + outcome, exportable.
- **Prompt-injection stance**: page content is untrusted input. v1 relies on user
  oversight (visible action timeline + on-page overlay + pause). Architecture keeps a
  `sanitizeObservations` hook (strip/flag credential-ish fields, form values) for later
  hardening. This is the #1 future upgrade, not an afterthought.

---

## 7. UI (side panel + in-page agent overlay)

### In-page agent overlay
Like the Claude-in-Chrome extension, the agent is **visible on the page it controls**.
A dedicated content script (isolated world, shadow-DOM layer with `pointer-events: none`,
injected into target tabs, auto-removed elsewhere) renders:

- **Cursor ghost**: an animated cursor, **visible whenever the agent has the tab
designated (including while idle** — a resting presence indicator), that glides to the
element about to be acted on (from the snapshot bbox) before the action fires.
- **Click ripples / keystroke flashes** at the moment of action.
- **Element highlight**: outlined + labeled box on the target element (role + name).
- **Active badge**: persistent corner chip — "browser-agent-ext is controlling this tab"
  with pause/stop, click-through to the panel. Also carries the danger-mode banner when
  permissions are skipped.

Semantics: the overlay is a **purely visual mirror** of actions dispatched via
content-script DOM events — we do not move the real cursor and never hijack real input
(page JS can't observe it; zero interference). It doubles as a safety feature: the user
always sees what the agent is doing. Toggleable in settings; suppressed in denylisted
contexts. Overlay state is message-driven from the tool host so it survives panel reloads.

### Side panel
- Chat thread with markdown + code rendering; streaming text.
- Agent action timeline: collapsible per-step cards ("Clicked 'Sign in' on example.com"),
  expandable to args/result/screenshot thumbnail.
- Composer: text input, attach current page / selection as context, model picker
  (grouped by provider, presets first), run controls (stop / pause / step-through for
  cautious mode).
- Keyboard shortcut to toggle panel (default `Ctrl+Shift+E` / `Cmd+Shift+E` on macOS, configurable).
- Light/dark following browser theme.

### Options page (full tab)
- Providers & keys: "Sign in with Hugging Face" button + connected-account state;
  OpenRouter key; custom OpenAI-compatible endpoints.
- Models: preset list editing, capability overrides.
- MCP servers: add/enable/disable, per-server tool allowlist (§8a).
- Target tabs / domain grants; permissions mode incl. danger toggle.
- Agent behavior: max steps, page-representation preference, custom system prompt.
- Data management: clear history.

## 8. Data & Persistence

- `chrome.storage.local`: conversations (IndexedDB wrapper for large histories),
  settings, provider configs, OAuth tokens, run checkpoints (resume), MCP server config.
- No server component. No telemetry. All state is local. (Deliberate: this is a
  trust-differentiating feature vs. closed competitors.)

## 8a. MCP support

A built-in **MCP client** (official `@modelcontextprotocol/sdk`, TS) running in the side
panel alongside the agent loop. MCP tools register into the same tool registry as native
tools (namespaced `mcp__<server>__<tool>`), passing through the identical permission
gate, timeline, and checkpointing.

- **v1 transport: remote servers only** — streamable HTTP (SSE fallback), configured as
  `{ name, url, headers? }` (headers carry bearer tokens/API keys). Each server origin
  gets a dynamic host-permission request on add (`optional_host_permissions`).
- **Deferred: stdio servers** — impossible from a pure extension; needs a small
  **native-messaging helper** binary (separate install). Transport is an interface
  (`McpTransport`) so the bridge slots in later.
- Lifecycle: connect on panel start for enabled servers; `tools/list` cached + refreshable;
  per-server enable/disable and tool allowlist; server errors surface as tool errors.
- Early target: Hugging Face's hosted MCP servers (`mcp.huggingface.co`) — synergy with
  the HF-first identity.

---

## 9. Cross-Browser Strategy (deferred)

Chrome-only in v1. WXT + `webextension-polyfill` keep a Firefox build a flag away;
known deltas to handle later: side panel vs `sidebarAction`, screenshot user-gesture
rules, `captureTab` differences. Not designed further until Chrome v1 works.

---

## 10. Repo Layout

```
browser-agent-ext/
├── package.json          # wxt
├── wxt.config.ts
├── src/
│   ├── entry/
│   │   ├── sidepanel/    # Svelte UI + agent loop host
│   │   ├── background/   # tool host service worker (tabs, scripting, webfetch)
│   │   ├── options/      # settings page (Svelte)
│   │   └── content/      # page agent script + overlay
│   ├── lib/
│   │   ├── providers/    # llm adapters (hf, openrouter, openai-compat)
│   │   ├── auth/         # HF OAuth device-code flow, token store
│   │   ├── agent/        # loop, tool registry, checkpointing
│   │   ├── tools/        # browser tools + webfetch + zod schemas
│   │   ├── mcp/          # MCP client, transport interface, namespacing
│   │   ├── page/         # snapshot extractors, ref resolution
│   │   ├── overlay/      # cursor ghost / ripples / badge (content-side)
│   │   ├── policy/       # permission gate
│   │   └── storage/      # persistence layer
│   └── shared/           # types, message protocol (zod)
├── test/                 # vitest + playwright e2e
└── docs/
```

Message protocol between panel ⇄ SW ⇄ content script is fully typed (zod schemas in
`shared/`), versioned.

---

## 11. Milestones

- **M0 — Skeleton**: WXT+Svelte scaffold; provider settings UI; HF OAuth device-code
  sign-in + token-paste fallback; OpenRouter key; streaming chat with no tools.
  (End-to-end "it talks". Verify OAuth scopes against router in this milestone.)
- **M1 — Eyes**: page snapshot extraction + `get_page_snapshot` + `webfetch`; agent
  answers questions about the current tab.
- **M2 — Hands**: click/type/navigate/scroll tools; target-tab designation; action
  timeline UI; pause/stop; checkpoint/resume; **in-page overlay v1** (cursor ghost +
  click ripple + active badge). Playwright E2E harness. (End-to-end "it does things".)
- **M3 — Vision & model UX**: live-catalog model picker with last-used/popular default;
  screenshot + set-of-mark mode for vision models.
- **M4 — MCP + polish**: MCP client (remote servers; HF MCP first), custom
  OpenAI-compatible endpoint UX, non-tool-calling fallback loop, `webfetch_read`,
  error recovery, Firefox flag hygiene.
- **M5 — Permissions v2**: rule engine, audit log, prompt-injection hardening.
- **M6 — Local**: WebLLM in-panel provider; user-typed localhost endpoints polished.

---

## 12. Open Questions

None — design frozen after round 2 (see `DECISIONS.md`). Implementation starts at M0.