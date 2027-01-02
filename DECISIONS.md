# Decisions Log

## Round 1 (initial grilling)

| # | Topic | Decision |
|---|-------|----------|
| D1 | Name | Keep `browser-agent-ext` for now. |
| D2 | Browsers | **Chrome first and only** for v1. Firefox deferred (WXT keeps it a build flag away). |
| D3 | Distribution | Sideload-first (`wxt` dev builds); keep layout Chrome-Web-Store-compatible. |
| D4 | Models | User-switchable model picker. Bundled presets in priority order: **Amazon Ergo, Meta Muse, Qwen4, GLM-5.x flash, Kimi K3** — used if available on the provider. (Verified Dec 2026: all five families live on the HF router and tool-capable.) |
| D5 | Autonomy scope | Agent reads/acts only on **user-designated target tabs**; may open/close tabs it creates; cannot touch other pre-existing tabs. Plus: **in-page UI over the active tab** (like the Claude extension) — realized as the agent overlay (§7 of DESIGN). |
| D6 | Destructive actions | Default confirm list stands (execute_script, closing non-agent tabs, denylist). **Plus a "dangerously skip permissions" mode**: off by default, type-to-confirm to enable, persistent visible banner, everything still logged. |
| D7 | Local models | **No localhost auto-detection.** User explicitly types an API URL (Ollama/vLLM/llama.cpp/etc.) via the custom OpenAI-compatible provider. Punted to later milestone (M6). |
| D8 | UI surface | Side panel **and** a **floating in-page overlay** showing agent mouse movement and especially clicks (cursor ghost, ripples, element highlight, active badge). |
| D9 | Memory | Conversation history only in v1; cross-session memory deferred. |
| D10 | Testing | vitest unit tests for providers/agent-loop/tool-schemas from day one; Playwright E2E (real Chrome + extension + fake LLM) from M2. **Implemented with puppeteer-core** (same intent: real Chrome + built extension + fake LLM; Playwright's extension loading proved clunkier in this environment). |
| D11 | Stack | **Svelte** (not Preact) for panel/options UI. WXT + TypeScript + Zod accepted. |
| D12 | Additions | (a) **MCP support**; (b) basic tools — **`webfetch`** now, `websearch` later; (c) **"Sign in with Hugging Face"** OAuth to obtain inference tokens instead of pasting them. |

## Research notes (for D4, D12c)

- HF router is OpenAI-compatible at `https://router.huggingface.co/v1`; catalog at
  `/v1/models` with capability flags; tool calling documented for supported models.
- Confirmed on router (Dec 2026): `amazon/ergo-1.0` (tools, reasoning),
  `meta/muse-spark-open` (tools, reasoning), `Qwen/Qwen4-35B-A3B` (tools, multimodal),
  GLM-5.x family incl. tool-capable GLM-5.4, `moonshotai/Kimi-K3` (tools, multimodal).
- HF OAuth supports **public clients (no secret)** with PKCE (S256) and device-code
  flows → extension can do "Sign in with HF" without a backend. Device code preferred:
  no redirect URI registration needed. Scopes to verify in M0.

## Round 3 (dual subagent review — applied)

Two fresh-context reviewers (general code review + test surface review) ran over the
M0–M2 codebase. Findings applied:

**Security/correctness fixes**
- **H1**: `close_tab` confirmation now judged against the tab being CLOSED
  (`actionTabOwned` from `args.tabId`), not the target tab — previously any
  agent-owned target tab made every `close_tab` skip confirmation.
- **H2**: `open_tab` now passes the denylist + http(s)-only check (was
  unguarded; `open_tab` could open `chrome://` URLs).
- **M1**: `navigate` no longer accepts an arbitrary `args.tabId` (schema + gate);
  it always targets the designated tab. Scoping now covers navigation.
- **H3**: stale/reused tab ids — `chrome.tabs.onRemoved` prunes
  `agentOwnedTabIds` + `targetTabIds`; `onStartup` clears both (ids are
  meaningless after restart).
- **M3**: webfetch store: `unlimitedStorage` permission + cumulative-size
  eviction (`evictDocs`), not just count.
- **M4**: custom provider ids are collision-free (`custom-<timestamp36>`).
- **M2**: danger mode now has the designed-in visibility: side-panel banner,
  overlay status cue on engage, and type-to-confirm ("ENABLE") to enable.
- **M5**: overlay shadow root is `closed` + MutationObserver re-attach if the
  page removes the host. Documented as advisory, not a trust anchor.
- **M6**: designating a new target disengages the previous tab's overlay.
- **L1–L3**: background reuses the defensive `loadSettings`; dead
  `CONTENT_TOOLS`/`TAB_TOOLS` exports removed; model-refresh race guarded;
  stop() resolves confirm cards; webfetch_read offset clamped; stray syntax
  cleaned; last-step tool results now reach the model via a final tool-less turn.
- **Self-review addition**: corrupt `dangerMode` strings no longer enable danger
  mode (fail-closed, strict boolean).

**Tests added** (from the test-surface review's ADD list; SKIP/OPTIONAL items ignored):
`test/policy.test.ts` (gate matrix incl. H1/M1/H2 regressions),
`test/providers.test.ts` (both catalog schemas + pickDefaultModel),
`test/settings.test.ts` (corrupt-storage self-healing, fail-closed dangerMode),
`test/webfetch.test.ts` (paging/search/eviction, after extracting pure logic to
`src/lib/webfetch.ts`), `test/tools.test.ts` (schema sanity), +2 SSE cases
(split multibyte UTF-8, null body). Smoke test got the missing skip guard
(P0: `pnpm test` was red-by-default without HF_TOKEN) + `HF_MODEL` env override.

**Deferred (milestone work, not review gaps)**: conversation persistence +
checkpointing, token/wall-clock budget guards, `Ctrl+Shift+E` command, ref
freshness position-bucket check, screenshot/read_selection/execute_script
implementations (gate entries kept for the future tools).

## Round 2 (answered — design frozen)

| # | Topic | Decision |
|---|-------|----------|
| D13 | MCP scope | **Remote-only in v1** (streamable HTTP/SSE). stdio deferred (future native-messaging helper). **HF's hosted MCP servers (`mcp.huggingface.co`) are the primary target.** |
| D14 | HF OAuth app | We register one public OAuth app and **ship its client id** in the build (settings-overridable); registration steps documented. Device-code flow. |
| D15 | `webfetch` | Limits OK (~2 MB, text/markdown, no binaries) **plus**: long content must NOT be dumped into the agent context. Returned as metadata + capped head excerpt + `fetchId`; agent pages/searches via new `webfetch_read` tool (offset/limit or keyword query). |
| D16 | `websearch` | **Punted** until needed; provider TBD. |
| D17 | Overlay idle state | Cursor ghost **visible while idle** whenever the agent has the tab designated (resting presence), gliding to targets during actions. |
| D18 | Model defaults | **No hardcoded model names at all.** Picker = live provider catalog; default = **last-used model if still available, else most popular**. (Supersedes D4's bundled preset list.) For current testing, default naturally lands on **Ergo** (`amazon/ergo-1.0`). |
## Round 4 (device-code prefill)

- `?user_code=` on HF's device page: tested — **ignored** by the page.
- HF's `/oauth/device` returns no `verification_uri_complete` (RFC 8628's
  optional prefill field). Verified live, twice.
- Decision: **no content-script autofill** (removed; maintainer preference —
  fragile against an uninspectable SPA behind a WAF). Client-side fallback is
  clipboard copy of the code at flow start + a manual Copy button.
- The proper fix is server-side (HF returns `verification_uri_complete` and/or
  the page reads `?user_code=`); a reference proposal is kept in
  `docs/hf-device-prefill-proposal.md` — **for reference only**.
- Per maintainer: do NOT assume HF will change anything. HF intentionally
  omits `verification_uri_complete` today and might change their mind later;
  until then the client uses only current, verified behavior (plain
  `verification_uri` + clipboard copy). A short-lived commit that pre-read the
  optional field was reverted (f41c850 reverts 836394c).

## Round 5 (in-browser inference, M6)

- **D19 | Local runtime | `@wllama/wllama` (llama.cpp → WebAssembly), not WebLLM.**
  wllama loads GGUF files directly from any URL (HF resolve links, local
  servers), speaks the OpenAI dialect including streamed `tool_calls` deltas,
  and caches multi-GB downloads in browser storage — so the agent loop gets
  tool-calling parity with remote providers through the same `ChatEvent`
  contract. WebLLM would require MLC-converted weights, which the maintainer's
  test model (unsloth Qwen3-4B GGUF) is not.
- **Opt-in packaging (D19b).** The wasm runtime (9.7 MB) is excluded from
  default builds to keep artifacts small (404 KB vs 11 MB); `pnpm
  build:local-model` produces the wasm-carrying build (copy → build → clean,
  so `public/` never keeps the binary between builds). The wllama JS is a lazy
  `import()` chunk. Runtime probes for the wasm before loading and fails with
  "not included in this build" instead of a module error. Feature is off by
  default (`localModel.enabled: false`); a multi-GB download is never a
  silent choice.
- **Where it runs:** the side panel page (same page as the agent loop), not
  the service worker — MV3 SWs die after ~30 s idle and a multi-GB wasm heap
  there is a bad idea. Closing the panel unloads the model; documented.
- **CPU wasm first.** Extension pages cannot be cross-origin isolated, so no
  pthreads; WebGPU acceleration deferred to a later round.
- Test model for this milestone: `unsloth/Qwen3-4B-Instruct-2507-GGUF`
  (Q4_K_M, ~2.5 GB), per maintainer.

## Round 6 (review round 5 fixes)

Review fan-out (general/tests/ui, fresh context) over the M6 slice produced 3 H and
10 M findings; all H plus the high-confidence M were fixed in one round:

- **e2e honesty:** live/local reply assertion now targets the assistant bubble
  (the user prompt bubble made `body.innerText` checks unfailable); SW console
  listeners attach per worker target and follow idle-restarts, with an explicit
  "listener attached" check; seed is written from the options page before the
  panel boots (boot() writes defaults and raced the seed); LOCAL mode bails
  immediately when the model fails to load; readiness asserted via select value,
  not `innerText` of a collapsed select; static GGUF server uses an ephemeral
  port and clean 416s.
- **Gate chokepoint:** `fill_and_submit` added to `SCOPED_TOOLS`; `webfetch`
  added to `URL_ARG_TOOLS` (denylist applies to fetches too, post-redirect
  `res.url` re-checked); `TABLESS_TOOLS` exported and a classification test
  asserts every `TOOL_SCHEMAS` entry is scoped/tabless/confirm — no page tool
  can slip past `check()` again.
- **Runtime fixes:** final tool-less turn accumulates text (was resetting per
  chunk, truncating persisted history); `chatStream` maps AbortError to
  done/aborted instead of a spurious "Network error"; password/`current-password`
  field values are masked in page snapshots (never sent to providers);
  webfetch checks `content-length` up front and cancels the stream at the cap;
  `handleMessage` has a default branch instead of resolving `undefined`.
- **Shared tool-call accumulator** extracted to `src/lib/chat-accumulate.ts`
  and unit-tested via a new `test/chat-stream.test.ts` (SSE contract: deltas,
  fragment accumulation, orphan-fragment drop, malformed-payload skip, HTTP
  error, abort, request body shape).
- **Settings:** `sanitizeProviders` validates `kind`/`baseUrl` (not just `id`)
  and coerces `enabled`; `localModel` sanitization is tested fail-closed.
- **UI:** `modelsGen` bumped before every `refreshModels` branch (stale remote
  catalog could contaminate the local selector); `hasCredential` mirrors
  `getCredential`'s expiry rule; disabled-in-browser-model while active falls
  back to the first usable provider; a11y labels/`aria-live`/progressbar on the
  new controls; IME-safe Enter; "Unload model" button wires the previously dead
  `unloadLocalModel`; "size unknown" copy before headers resolve.

Deferred (logged, not fixed): mock tool-call e2e scenario (covers gate+loop+bg
round-trip); cancel + persistent indicator for multi-GB downloads; splitting
`targetTabIds` out of the settings blob to end the read-modify-write race;
hardcoded default GGUF URL kept per D19 despite D18's no-hardcoded-models rule
(feature is off by default).

## Round 7 (WebGPU, context size, tab semantics)

- **D20 | In-browser backend | WebGPU on, CPU fallback automatic.** wllama v4
  offloads all layers to WebGPU whenever `isSupportWebGPU()`; verified live in
  the extension-page context (sandbox Chrome via SwiftShader; laptop Chrome via
  real GPU). Settings expose `localModel.webgpu` (default true) as the
  CPU-only escape hatch (`n_gpu_layers: 0`); the ready bar shows a WebGPU/CPU
  chip so the backend is never a mystery. No worker/CSP obstacle: main
  inference is one main-thread wasm instance; workers only appear for >4 GB
  RPC shards.
- **D21 | In-browser context size | explicit `n_ctx: 4096`.** wllama's default
  (1024) is below the agent's own footprint: system prompt + tool schemas ≈
  2037 tokens, which the backend rejects with `exceed_context_size_error`
  (captured from wllama's logger). 4096 keeps the KV cache inside what the
  wasm heap can hold next to 4 B-class weights on CPU-only runs. Longer
  conversations belong to the deferred budget-guard milestone, not to a
  silent context bump.
- **wllama's internal logger is relabeled** (`[wllama]`, backend errors at
  warn level): its `logger().error` fired console-level noise for backend
  inference failures while the user-facing error already surfaces in the chat
  thread; app-level console-error checks must stay meaningful.
- **Tab semantics (user report).** "Current tab" meant the tab the user is
  viewing; page tools target the *designated* tab. Fixes: the panel re-resolves
  on `chrome.tabs.onActivated` (the chip never goes stale), and every user turn
  injects a context note naming the live active tab vs the designated tab, so
  the agent resolves "this page"/"current tab" correctly instead of guessing.

## Round 8 (bug-hunt fan-out round 1 fixes)

Five read-only hunters (runtime / browser / ui / packaging / data) over 8141d86.
Substantiated findings fixed in one round:

- **Stop/confirm race (runtime F1):** Stop during a gated tool's bg round-trip
  used to leave a fresh Approve card that would execute the cancelled action;
  the loop now checks `signal.aborted` before `requestConfirm`.
- **Panel wedge (runtime F2/ui F2):** an unguarded `await` between
  `running = true` and the run's `try` could leave the panel permanently
  stuck (Stop couldn't clear `running`); the abort controller is now created
  first and the pre-run section is guarded.
- **Unloaded heap (runtime F3):** `unloadLocalModel` dropped the JS reference
  but never called wllama's `exit()` — the multi-GB wasm heap leaked and a
  reload could stack a second instance beside a live run. Now `exit()` is
  called and the Unload button is disabled during a run.
- **Stale history (runtime F4/ui F3):** errored turns no longer persist an
  earlier step's narration (or a fabricated "(no text response)") as the
  assistant answer; failed runs leave tool cards reconciled to `error`
  instead of spinning forever.
- **One-way selects (ui/data F1):** provider AND model pickers never wrote
  state (Svelte 5 one-way `value` + handlers that ignored the event) — the
  display lied about what ran; both now read the event and persist.
  (Provider half landed in 63276f2 after the user's report; model half here.)
- **Dangling provider id (ui F4/data F3):** `removeProvider` reassigns the
  active id; `loadSettings` validates `activeProviderId` membership.
- **Tab-less gate deadlock (browser F1):** the designated tab's URL was fed
  to the denylist for every tool, deadlocking the agent when the tab sat on
  a denied origin; URL resolution is scoped to `SCOPED_TOOLS`.
- **webfetch maxChars (browser F2):** clamped to [1, 20000]; negatives no
  longer slice from the end.
- **fill semantics (browser F3):** `fill_and_submit` replaces the field value
  (`replace: true` through the protocol) instead of appending to whatever the
  site pre-filled.
- **wait_for/press_key honesty (browser F5/F6):** criterion-less `wait_for`
  fails fast instead of burning 30s; Enter now compensates for synthetic-event
  default-action loss with `requestSubmit()` like the type path.
- **SSE connection release (runtime F6):** `parseSse` cancels its reader in
  `finally` so `[DONE]`/abort exits don't hold connections per step.
- **Panel toggle windows (browser F7):** `verifyPanelOpen` reconciles over
  all windows, not just the last-active tab's.
- **Prune races (data F4):** concurrent `tabs.onRemoved` prunes are
  serialized through a chain.
- **Clear-all honesty (data F5):** "Clear ALL local data" now also clears the
  wllama OPFS cache (dynamic `CacheManager` import), which chrome.storage
  cannot reach.
- **Packaging (packaging F2/F3):** `build:local-model` cleans the copied wasm
  even when the middle build fails; stamp hooks added for dev/zip/firefox.
- **D20 correction:** wllama 4.1.0 always spawns a same-origin module worker
  (blob:) and an OPFS utility worker under `useCache`; both pass MV3 CSP and
  the e2e exercises them, so the conclusion stands — but ">4 GB RPC shards"
  remain unusable in extension pages (no cross-origin isolation). Guarded by
  documentation, not code.

Deferred (logged): settings-blob read-modify-write race across panel/options/
background writers (data F2); overlay engage on agent-opened tabs (browser
F4); concurrent `loadLocalModel` option mismatch (runtime F7).
