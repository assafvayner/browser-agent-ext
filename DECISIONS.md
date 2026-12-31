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
| D10 | Testing | vitest unit tests for providers/agent-loop/tool-schemas from day one; Playwright E2E (real Chrome + extension + fake LLM) from M2. |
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
checkpointing, token/wall-clock budget guards, `Alt+Shift+A` command, ref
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
