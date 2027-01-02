<script lang="ts">
import { onMount } from 'svelte';
import type { AppSettings, ChatMessage, ModelInfo, ProviderConfig } from '@/shared/types';
import type { BgToPanel, TabInfo } from '@/shared/protocol';
import { loadSettings, providerRequiresCredential, saveSettings } from '@/lib/settings';
import { listModels, pickDefaultModel } from '@/lib/providers';
import { renderMarkdown } from '@/lib/markdown';
import { runAgent, type RunEvent } from '@/lib/agent/loop';
import { BUILD_ID } from '@/lib/build-info';
import {
  localRuntimeAvailable,
  LOCAL_MODEL_ID,
  LOCAL_PROVIDER_CONFIG,
  LOCAL_PROVIDER_ID,
  getLocalModelState,
  isLocalReady,
  loadLocalModel,
  onLocalModelState,
  unloadLocalModel,
  type LocalModelState,
} from '@/lib/local-model';

type UiItem =
  | { kind: 'user'; text: string }
  | { kind: 'assistant'; text: string; streaming?: boolean; provenance?: string }
  | {
      kind: 'tool';
      callId: string;
      name: string;
      argsText: string;
      status: 'running' | 'ok' | 'error' | 'denied' | 'confirm';
      result?: string;
      reason?: string;
    }
  | { kind: 'error'; message: string };

let settings = $state<AppSettings | null>(null);
let models = $state<ModelInfo[]>([]);
let modelsLoading = $state(false);
let modelError = $state('');
let selectedModel = $state('');
let items = $state<UiItem[]>([]);
// Set per run in send(); stamps assistant items created mid-stream (the
// initial bubble already carries its own stamp).
let lastProvenance = '';
let input = $state('');
let running = $state(false);
let abort: AbortController | null = null;
let history = $state<ChatMessage[]>([]);
let targetTab = $state<TabInfo | null>(null);
let confirmResolver: ((ok: boolean) => void) | null = null;
let bootError = $state('');
let modelsGen = 0;
/** Context notes (e.g. fresh grants) injected into the next run (feedback #6). */
let contextNotes = $state<string[]>([]);
let localState = $state<LocalModelState>(getLocalModelState());
// Whether this build bundles the wasm runtime (opt-in packaging, D19b).
// null = probe in flight; false = default build: configuration affordances
// are hidden/greyed instead of promising a download that can't happen.
let runtimePresent = $state<boolean | null>(null);

function fmtMb(bytes: number): string {
  return (bytes / 1024 / 1024).toFixed(0);
}

function localLoadPct(s: LocalModelState): number {
  if (s.phase !== 'downloading' || s.total <= 0) return 0;
  return Math.min(100, Math.round((s.loaded / s.total) * 100));
}

function clickLoadLocal(): void {
  if (!settings) return;
  void loadLocalModel(settings.localModel.url, { webgpu: settings.localModel.webgpu }).catch(() => {
    /* state carries the error message for the UI */
  });
}

function clickUnloadLocal(): void {
  unloadLocalModel();
  void refreshModels();
}

onMount(async () => {
  try {
    await boot();
  } catch (err) {
    // The build id makes stale-bundle confusion diagnosable at a glance.
    console.error(`[browser-agent-ext] sidepanel boot failed (build ${BUILD_ID}):`, err);
    bootError = String((err as Error)?.message ?? err);
  }
});

// Keep the load-progress UI live (download %, phase changes).
onMount(() =>
  onLocalModelState((s) => {
    localState = s;
    if (s.phase === 'ready' && settings?.activeProviderId === LOCAL_PROVIDER_ID) {
      void refreshModels();
    }
  }),
);

// Round-6 user report: the panel kept showing a stale tab picture after the
// user switched tabs. Re-resolve on activation so the chip never lies.
onMount(() => {
  const onActivated = () => void refreshTargetTab();
  chrome.tabs.onActivated.addListener(onActivated);
  return () => chrome.tabs.onActivated.removeListener(onActivated);
});

async function boot() {
  settings = await loadSettings();
  runtimePresent = await localRuntimeAvailable();
  if (!settings.activeProviderId) {
    const first = settings.providers.find((p) => p.enabled && hasCredential(p));
    settings.activeProviderId = first?.id ?? settings.providers[0]?.id;
    await saveSettings(settings);
  }
  await refreshTargetTab();
  await refreshModels();

  // Stop requests coming from the in-page overlay badge.
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === 'overlay:stopRequested' && running) stop();
  });

  // Pick up settings changes made elsewhere (e.g. signing in with Hugging
  // Face in the options tab) without needing to close/reopen the panel.
  chrome.storage.onChanged.addListener((changes, area) => {
    // Fires mid-run too: grants are recorded as context notes for the next
    // run (onSettingsChanged skips catalog refetches while running).
    if (area === 'local' && changes['settings']) {
      void onSettingsChanged();
    }
  });
}

async function onSettingsChanged() {
  try {
    const prev = settings;
    settings = await loadSettings();

    // Round-5 ui-M1: feature switched off while active must not leave a
    // dangling selection that still runs against the disabled feature.
    if (!settings.localModel.enabled && settings.activeProviderId === LOCAL_PROVIDER_ID) {
      const fallback =
        settings.providers.find((p) => p.enabled && hasCredential(p)) ??
        settings.providers.find((p) => p.enabled && !providerRequiresCredential(p));
      if (fallback) {
        settings.activeProviderId = fallback.id;
        await saveSettings(settings);
      }
    }

    // Feedback #6: announce fresh grants to the agent on its next run, so a
    // mid-conversation permission grant resumes proactively.
    const added = settings.targetTabIds.filter((id) => !prev?.targetTabIds.includes(id));
    if (added.length > 0) {
      const res = (await chrome.runtime.sendMessage({ type: 'tabs:list' })) as BgToPanel;
      const tabs = res.type === 'tabs:list' ? res.tabs : [];
      for (const id of added) {
        const t = tabs.find((tab) => tab.id === id);
        contextNotes = [
          ...contextNotes,
          `User granted agent control of tab ${id}${t ? ` (${t.title || t.url})` : ''}. Page tools can target it now.`,
        ];
      }
    }

    // Credentials may have appeared/disappeared (e.g. OAuth sign-in in the
    // options tab). Only refetch the model catalog when the inputs to it
    // actually changed — and never mid-run, to avoid disturbing an active run.
    const prevProv = prev?.providers.find((p) => p.id === prev.activeProviderId);
    const nextProv = settings.providers.find((p) => p.id === settings.activeProviderId);
    const credChanged =
      Boolean(prevProv && hasCredential(prevProv)) !== Boolean(nextProv && hasCredential(nextProv));
    const providerChanged = prev?.activeProviderId !== settings.activeProviderId;
    if (!running && (credChanged || providerChanged || models.length === 0)) {
      await refreshModels();
    }
    await refreshTargetTab();
  } catch (err) {
    console.warn('[browser-agent-ext] settings reload failed:', err);
  }
}

function hasCredential(p: ProviderConfig): boolean {
  // Mirror getCredential()'s expiry rule (round-5 ui-M2): an expired OAuth
  // token is not a credential, so the UI can point at re-sign-in instead of
  // dumping a raw 401.
  if (p.kind === 'huggingface' && p.oauth?.accessToken) {
    const expired = p.oauth.expiresAt !== undefined && p.oauth.expiresAt < Date.now();
    if (!expired) return true;
  }
  return Boolean(p.apiKey);
}

/** Active provider runs unauthenticated (keyless local server, on purpose). */
function unauthActive(): boolean {
  const p = activeProvider();
  if (!p || p.id === LOCAL_PROVIDER_ID) return false;
  return !hasCredential(p) && !providerRequiresCredential(p);
}

function providerLabelSuffix(p: ProviderConfig): string {
  if (p.id === LOCAL_PROVIDER_ID || hasCredential(p)) return '';
  return providerRequiresCredential(p) ? ' (no key)' : ' (no auth)';
}

function activeProvider(): ProviderConfig | undefined {
  if (settings?.activeProviderId === LOCAL_PROVIDER_ID) return LOCAL_PROVIDER_CONFIG;
  return settings?.providers.find((p) => p.id === settings.activeProviderId);
}

async function refreshTargetTab() {
  if (!settings || settings.targetTabIds.length === 0) {
    targetTab = null;
    return;
  }
  let res: BgToPanel;
  try {
    res = (await chrome.runtime.sendMessage({ type: 'tabs:list' })) as BgToPanel;
  } catch {
    // Round-7 hunt (ui F5): an unguarded rejection here goes unhandled and
    // leaves the chip stale; keep the previous chip instead.
    return;
  }
  if (res.type === 'tabs:list') {
    const ids = settings.targetTabIds;
    const tab = res.tabs.find((t) => t.id === ids[ids.length - 1]) ?? null;
    targetTab = tab;
  }
}

async function designateCurrentTab() {
  if (!settings) return;
  let res: BgToPanel;
  try {
    res = (await chrome.runtime.sendMessage({ type: 'tabs:getActive' })) as BgToPanel;
  } catch (err) {
    // Round-7 hunt (ui F5): surface rather than reject unhandled.
    console.warn('[browser-agent-ext] designate current tab failed:', err);
    return;
  }
  if (res.type !== 'tabs:active' || !res.tab) return;
  // M6 fix: disengage the overlay on the previous target so stale badges
  // don't linger on pages the agent no longer controls.
  if (targetTab && targetTab.id !== res.tab.id) {
    await chrome.runtime.sendMessage({ type: 'overlay:disengage', tabId: targetTab.id }).catch(() => {});
  }
  if (!settings.targetTabIds.includes(res.tab.id)) {
    settings.targetTabIds = [...settings.targetTabIds, res.tab.id];
    await saveQuietly();
  }
  targetTab = res.tab;
  // Engage the overlay so the agent's presence is visible even while idle (D17).
  await chrome.runtime.sendMessage({ type: 'overlay:engage', tabId: res.tab.id });
  if (settings.dangerMode) {
    await chrome.runtime
      .sendMessage({ type: 'overlay:status', tabId: res.tab.id, text: '⚠ Danger mode: confirmations skipped' })
      .catch(() => {});
  }
}

/** Fire-and-forget save that can't become an unhandled rejection (L2). */
async function saveQuietly() {
  try {
    if (settings) await saveSettings(settings);
  } catch (err) {
    console.warn('[browser-agent-ext] settings save failed:', err);
  }
}

async function refreshModels() {
  const provider = activeProvider();
  if (!provider || !settings) return;
  // Bump FIRST (round-5 ui-H1): every branch, including the local one, must
  // invalidate in-flight catalog fetches from a previous provider.
  const gen = ++modelsGen;
  // In-browser model: no catalog to fetch; the "model" exists once the GGUF
  // is loaded into wasm.
  if (provider.id === LOCAL_PROVIDER_ID) {
    models = isLocalReady() ? [{ id: LOCAL_MODEL_ID }] : [];
    selectedModel = isLocalReady() ? LOCAL_MODEL_ID : '';
    modelError = '';
    modelsLoading = false;
    return;
  }
  models = [];
  modelError = '';
  selectedModel = '';
  // Keyless is only a blocker for providers that mandate auth (HF router,
  // OpenRouter). OpenAI-compatible local servers run fine without a key.
  if (providerRequiresCredential(provider) && !hasCredential(provider)) {
    modelError = `${provider.name} needs a token/key — open settings (⚙).`;
    return;
  }
  modelsLoading = true;
  try {
    const list = await listModels(provider);
    if (gen !== modelsGen) return;
    models = list;
    selectedModel = pickDefaultModel(models, settings.lastUsedModel[provider.id]) ?? '';
  } catch (err) {
    if (gen === modelsGen) modelError = (err as Error).message;
  } finally {
    if (gen === modelsGen) modelsLoading = false;
  }
}

function onProviderChange(e: Event) {
  // Round-6 hunt (H): the select is one-way in Svelte 5 without bind:value,
  // and this handler used to only refetch models — picking a provider changed
  // the display but never the run. Persist the choice, then refetch.
  const v = (e.currentTarget as HTMLSelectElement).value;
  if (!settings || v === settings.activeProviderId) return;
  settings.activeProviderId = v;
  void saveQuietly();
  void refreshModels();
}

function onModelChange(e: Event) {
  // Round-7 hunt (ui F1): same one-way-select trap as the provider picker —
  // read the event, write state, and persist the last-used memory with the
  // NEW value (the old handler persisted the stale one).
  if (!settings) return;
  const v = (e.currentTarget as HTMLSelectElement).value;
  if (!v || v === selectedModel) return;
  selectedModel = v;
  const prov = settings.activeProviderId;
  if (prov) {
    settings.lastUsedModel[prov] = v;
    void saveQuietly();
  }
}

async function send() {
  const provider = activeProvider();
  const text = input.trim();
  if (!provider || !text || running || !selectedModel || !settings) return;

  input = '';
  items = [...items, { kind: 'user', text }];
  // Provenance stamp: the reply bubble carries the provider/model/stream that
  // produced it, stamped from the same values the loop dispatches on, so the
  // display cannot drift from what actually ran (user report: "the display may
  // not match the model actually being used").
  const isLocal = provider.id === LOCAL_PROVIDER_ID;
  const streamLabel = isLocal
    ? `in-browser wasm${localState.phase === 'ready' ? (localState.gpu ? ' · WebGPU' : ' · CPU') : ''}`
    : `remote · ${provider.baseUrl}`;
  const provenance = `${provider.name} · ${selectedModel} · ${streamLabel}`;
  lastProvenance = provenance;
  items = [...items, { kind: 'assistant', text: '', streaming: true, provenance }];
  console.info(
    `[browser-agent-ext] run start (build ${BUILD_ID}): provider=${provider.id} ` +
      `model=${selectedModel} stream=${isLocal ? 'localChatStream (in-browser)' : `chatStream -> ${provider.baseUrl}`}`,
  );
  running = true;
  abort = new AbortController();
  // Round-6 user report: "current tab" meant the tab the user is LOOKING at,
  // while page tools target the DESIGNATED tab. Announce the live active tab
  // on every turn so the agent resolves references correctly.
  // Round-7 hunt (runtime F2 / ui F2): this await used to sit outside any
  // try, so a port-close rejection left running=true with abort=null forever
  // (Stop couldn't clear running; the panel was dead until reopened).
  try {
    const activeRes = (await chrome.runtime.sendMessage({ type: 'tabs:getActive' })) as BgToPanel;
    if (activeRes.type === 'tabs:active' && activeRes.tab) {
      contextNotes = [
        ...contextNotes,
        `User is currently viewing tab ${activeRes.tab.id} (${activeRes.tab.title || activeRes.tab.url}). ` +
          `"Current tab"/"this page" refers to that tab. ` +
          `Agent-controlled page tools target tab ${targetTab ? targetTab.id : '(none designated)'}.`,
      ];
    }
  } catch (err) {
    running = false;
    abort = null;
    items = items.map((it) => (it.kind === 'assistant' ? { ...it, streaming: false } : it));
    items = [...items, { kind: 'error', message: `Run setup failed: ${(err as Error).message}` }];
    return;
  }
  // Badge truthfulness: enable Stop + say "working" while the run lives.
  if (targetTab) {
    void chrome.runtime
      .sendMessage({ type: 'overlay:status', tabId: targetTab.id, text: 'Agent is working…', active: true })
      .catch(() => {});
  }

  // Inject pending context notes (e.g. "tab X is now available") as a system
  // message on this run, then clear them (feedback #6).
  const requestMessages: ChatMessage[] = [
    ...(contextNotes.length > 0
      ? [{ role: 'system' as const, content: contextNotes.join('\n') }]
      : []),
    ...history,
    { role: 'user', content: text },
  ];
  contextNotes = [];
  let assistantText = '';
  let failed = false;

  try {
    assistantText = await runAgent({
      provider,
      model: selectedModel,
      messages: requestMessages,
      maxSteps: settings.maxSteps,
      signal: abort.signal,
      targetTabId: () => {
        const s = settings!;
        return s.targetTabIds.length > 0 ? s.targetTabIds[s.targetTabIds.length - 1] : undefined;
      },
      requestConfirm: (req) =>
        new Promise<boolean>((resolve) => {
          confirmResolver = resolve;
          items = items.map((it) =>
            it.kind === 'assistant' && it.streaming ? { ...it, streaming: false } : it,
          );
          items = [
            ...items,
            {
              kind: 'tool',
              callId: req.callId,
              name: req.name,
              argsText: req.argsText,
              status: 'confirm',
              reason: req.reason,
            },
          ];
        }),
      onEvent: (ev: RunEvent) => applyEvent(ev),
    });
  } catch (err) {
    failed = true;
    items = [...items, { kind: 'error', message: (err as Error).message }];
  } finally {
    // Finalize any streaming assistant bubble.
    items = items.map((it) => (it.kind === 'assistant' ? { ...it, streaming: false } : it));
    // Round-7 hunt (ui F3): a failed run must not leave tool cards spinning
    // forever, and must not fabricate an assistant reply in persisted
    // history (it would become ground truth for every later turn).
    items = items.map((it) =>
      it.kind === 'tool' && (it.status === 'running' || it.status === 'confirm')
        ? { ...it, status: 'error' as const, result: it.result ?? 'run ended before this action resolved' }
        : it,
    );
    if (!failed) {
      history = [
        ...history,
        { role: 'user', content: text },
        { role: 'assistant', content: assistantText || '(no text response)' },
      ];
    }
    running = false;
    abort = null;
    confirmResolver = null;
    if (targetTab) {
      void chrome.runtime
        .sendMessage({ type: 'overlay:status', tabId: targetTab.id, text: 'Agent idle', active: false })
        .catch(() => {});
    }
    settings.lastUsedModel[provider.id] = selectedModel;
    saveQuietly();
  }

  function applyEvent(ev: RunEvent) {
    switch (ev.type) {
      case 'assistant_delta': {
        const last = items[items.length - 1];
        if (last?.kind === 'assistant') {
          last.text += ev.text;
          items = items;
        } else {
          items = [...items, { kind: 'assistant', text: ev.text, streaming: true, provenance: lastProvenance }];
        }
        break;
      }
      case 'tool_call': {
        items = items.map((it) => (it.kind === 'assistant' && it.streaming ? { ...it, streaming: false } : it));
        items = [
          ...items,
          { kind: 'tool', callId: ev.callId, name: ev.name, argsText: ev.argsText, status: 'running' },
        ];
        break;
      }
      case 'tool_result': {
        items = items.map((it) =>
          it.kind === 'tool' && it.callId === ev.callId
            ? { ...it, status: ev.ok ? ('ok' as const) : ('error' as const), result: ev.result }
            : it,
        );
        items = items;
        break;
      }
      case 'denied': {
        items = items.map((it) =>
          it.kind === 'tool' && it.callId === ev.callId ? { ...it, status: 'denied' as const } : it,
        );
        items = items;
        break;
      }
      case 'error':
        items = [...items, { kind: 'error', message: ev.message }];
        break;
      case 'done':
        break;
      case 'confirm_required':
      case 'step_start':
        break;
    }
  }
}

function stop() {
  abort?.abort();
  confirmResolver?.(false);
  confirmResolver = null;
  // L2 fix: don't leave a stuck Approve/Deny card behind.
  items = items.map((it) =>
    it.kind === 'tool' && it.status === 'confirm' ? { ...it, status: 'denied' as const } : it,
  );
}

function resolveConfirm(ok: boolean) {
  confirmResolver?.(ok);
  confirmResolver = null;
  items = items.map((it) =>
    it.kind === 'tool' && it.status === 'confirm' ? { ...it, status: ok ? ('running' as const) : ('denied' as const) } : it,
  );
}

function openSettings() {
  // Full tab, not the cramped open_in_tab:false dialog.
  chrome.tabs.create({ url: chrome.runtime.getURL('options.html') });
}

function argsPreview(argsText: string): string {
  try {
    const obj = JSON.parse(argsText || '{}') as Record<string, unknown>;
    return Object.entries(obj)
      .map(([k, v]) => `${k}: ${String(v).slice(0, 60)}`)
      .join(', ');
  } catch {
    return argsText.slice(0, 120);
  }
}
</script>

<main>
  <header>
    <select onchange={onProviderChange} value={settings?.activeProviderId ?? ''} aria-label="Active provider">
      {#each settings?.providers ?? [] as p (p.id)}
        <option value={p.id}>{p.name}{providerLabelSuffix(p)}</option>
      {/each}
      {#if settings?.localModel.enabled && runtimePresent}
        <option value={LOCAL_PROVIDER_ID}>🖥 {LOCAL_PROVIDER_CONFIG.name}</option>
      {/if}
    </select>
    <select onchange={onModelChange} value={selectedModel} disabled={modelsLoading || models.length === 0} aria-label="Model">
      {#if modelsLoading}
        <option>loading…</option>
      {:else if models.length === 0}
        <option>no models</option>
      {/if}
      {#each models as m (m.id)}
        <option value={m.id}>{m.id}</option>
      {/each}
    </select>
    <button class="icon" title="Settings" onclick={openSettings}>⚙</button>
  </header>

  <div class="targetbar">
    {#if targetTab}
      <span class="chip" title={targetTab.url}>
        🎯 {targetTab.title || targetTab.url}
      </span>
      
    {:else}
      <span class="muted small">No target tab yet</span>
    {/if}
    <button onclick={designateCurrentTab} title="Let the agent read and act on this tab">Use this tab</button>
  </div>

  {#if bootError}
    <div class="setupbar">
      <p class="error small">Startup failed: {bootError}</p>
    </div>
  {/if}

  {#if settings?.dangerMode}
    <div class="dangerbar">⚠ Danger mode — the agent acts without confirmations</div>
  {/if}

  {#if unauthActive()}
    <div class="setupbar">
      <p class="muted small">
        No key set — requests are sent unauthenticated, which is fine for local
        servers (llama.cpp, Ollama, vLLM).
      </p>
    </div>
  {/if}

  {#if settings?.localModel.enabled && runtimePresent === false}
    <div class="setupbar" aria-live="polite">
      <p class="error small">
        In-browser runtime is not included in this build. Rebuild with
        <code>pnpm build:local-model</code>.
      </p>
    </div>
  {:else if settings?.localModel.enabled && localState.phase !== 'ready'}
    <div class="setupbar" aria-live="polite">
      {#if localState.phase === 'downloading'}
        {#if localState.total > 0}
          <p
            class="small"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={localLoadPct(localState)}
          >
            Downloading model… {localLoadPct(localState)}%
            ({fmtMb(localState.loaded)} / {fmtMb(localState.total)} MB)
          </p>
        {:else}
          <p class="small">Downloading model… (size unknown)</p>
        {/if}
      {:else if localState.phase === 'loading'}
        <p class="small">Initializing WebAssembly runtime…</p>
      {:else if localState.phase === 'error'}
        <p class="error small">Model load failed: {localState.message}</p>
        <button onclick={clickLoadLocal}>Retry</button>
      {:else}
        <p class="muted small">
          In-browser model not loaded. The GGUF downloads once (~2.5 GB for
          the default), is cached by the browser, then runs in this panel.
        </p>
        {#if settings.activeProviderId !== LOCAL_PROVIDER_ID}
          <p class="muted small">
            To chat with it, pick “🖥 {LOCAL_PROVIDER_CONFIG.name}” in the
            provider selector above once loaded.
          </p>
        {/if}
        <button onclick={clickLoadLocal}>Download &amp; load</button>
      {/if}
    </div>
  {/if}

  {#if settings?.localModel.enabled && localState.phase === 'ready'}
    <div class="setupbar">
      <p class="muted small">
        In-browser model loaded{localState.modelName ? ` (${localState.modelName})` : ''} —
        {#if localState.gpu}
          <span class="chip" title="Layers offloaded to WebGPU">WebGPU</span>
        {:else}
          <span class="chip" title="No WebGPU in this browser (or disabled in settings); running on CPU wasm">CPU</span>
        {/if}
      </p>
      <button
        onclick={clickUnloadLocal}
        disabled={running}
        title={running ? 'Stop the run before unloading' : 'Free the wasm heap; the model reloads on next use'}
      >
        Unload model
      </button>
    </div>
  {/if}

  {#if modelError}
    <div class="setupbar">
      <p class="error small">{modelError}</p>
      <button onclick={openSettings}>Open settings</button>
    </div>
  {/if}

  <section class="chat">
    {#if items.length === 0}
      <p class="muted empty">
        1. Open a page you want help with.<br />
        2. Click "Use this tab".<br />
        3. Ask me to do something.<br /><br />
        <span class="small">(Reload the page once after installing the extension so the
        page agent can load.)</span>
      </p>
    {/if}
    {#each items as it, i (i)}
      {#if it.kind === 'user'}
        <div class="msg user"><div class="bubble">{it.text}</div></div>
      {:else if it.kind === 'assistant'}
        <div class="msg">
          <div class="bubble md">
            {#if it.streaming && !it.text}
              …
            {:else}
              <!-- markdown-it with html:false escapes any HTML in model
                   output; see src/lib/markdown.ts for the security model. -->
              {@html renderMarkdown(it.text)}
            {/if}
          </div>
          {#if it.provenance}
            <div class="prov muted small">{it.provenance}</div>
          {/if}
        </div>
      {:else if it.kind === 'error'}
        <div class="errorline">⚠ {it.message}</div>
      {:else if it.kind === 'tool'}
        <div class="tool {it.status}">
          <div class="tool-head">
            <span class="tool-name">{it.name}</span>
            <span class="tool-args">{argsPreview(it.argsText)}</span>
            {#if it.status === 'running'}<span>⏳</span>
            {:else if it.status === 'ok'}<span>✓</span>
            {:else if it.status === 'error'}<span>✗</span>
            {:else if it.status === 'denied'}<span>🚫</span>
            {/if}
          </div>
          {#if it.result}
            <div class="tool-result">{it.result.slice(0, 400)}{#if it.result.length > 400}…{/if}</div>
          {/if}
          {#if it.status === 'confirm'}
            <div class="confirm">
              <div>{it.reason}</div>
              <div class="row">
                <button class="approve" onclick={() => resolveConfirm(true)}>Approve</button>
                <button onclick={() => resolveConfirm(false)}>Deny</button>
              </div>
            </div>
          {/if}
        </div>
      {/if}
    {/each}
  </section>

  <footer>
    <textarea
      rows="2"
      placeholder="Message…"
      title="Enter to send, Shift+Enter for newline"
      bind:value={input}
      disabled={running}
      onkeydown={(e) => {
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
          e.preventDefault();
          send();
        }
      }}
    ></textarea>
    {#if running}
      <button class="stop" onclick={stop}>Stop</button>
    {:else}
      <button onclick={send} disabled={!input.trim() || !selectedModel}>Send</button>
    {/if}
  </footer>
</main>

<style>
  main {
    display: flex;
    flex-direction: column;
    height: 100vh;
  }

  header {
    display: flex;
    gap: 6px;
    padding: 8px;
    border-bottom: 1px solid var(--border);
  }

  header select {
    flex: 1;
    min-width: 0;
  }

  .icon {
    width: 32px;
    height: 32px;
    padding: 0;
    display: grid;
    place-items: center;
    background: none;
    border: 1px solid var(--border);
    border-radius: 6px;
  }

  .targetbar {
    display: flex;
    gap: 8px;
    align-items: center;
    padding: 6px 8px;
    border-bottom: 1px solid var(--border);
  }

  .targetbar button,
  .setupbar button {
    margin-left: auto;
    font-size: 12px;
    padding: 4px 10px;
    border-radius: 6px;
    border: 1px solid var(--border);
    background: none;
    white-space: nowrap;
  }

  .targetbar button:hover:not(:disabled),
  .setupbar button:hover:not(:disabled) {
    filter: brightness(0.97);
  }

  .chip {
    font-size: 12px;
    border: 1px solid var(--border);
    border-radius: 999px;
    padding: 2px 10px;
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .setupbar {
    display: flex;
    gap: 8px;
    align-items: center;
    padding: 6px 8px;
    border-bottom: 1px solid var(--border);
  }

  .dangerbar {
    padding: 6px 8px;
    font-size: 12px;
    font-weight: 600;
    color: var(--accent-fg);
    background: var(--error);
  }

  .setupbar button {
    margin-left: auto;
    font-size: 12px;
    padding: 4px 10px;
    border-radius: 6px;
    border: 1px solid var(--border);
    background: none;
    white-space: nowrap;
  }

  .small { font-size: 12px; }
  /* Provenance stamp under assistant bubbles: which provider/model/stream
     produced the reply (user report: display must not drift from runtime). */
  .prov { margin: 2px 2px 8px; }
  .error { color: var(--error); }
  .muted { color: var(--muted); }

  .chat {
    flex: 1;
    overflow-y: auto;
    padding: 10px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .empty {
    color: var(--muted);
    margin: auto;
    text-align: center;
    padding: 0 16px;
    line-height: 1.5;
  }

  .msg { display: flex; }
  .msg.user { justify-content: flex-end; }

  .bubble {
    max-width: 92%;
    padding: 8px 10px;
    border-radius: 10px;
    border: 1px solid var(--border);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }

  /* Markdown rendering for assistant output (src/lib/markdown.ts). */
  .bubble.md {
    white-space: normal;
  }

  .bubble.md :global(p) {
    margin: 0 0 8px;
  }

  .bubble.md :global(p:last-child) {
    margin-bottom: 0;
  }

  .bubble.md :global(h1),
  .bubble.md :global(h2),
  .bubble.md :global(h3),
  .bubble.md :global(h4) {
    margin: 10px 0 6px;
    font-size: 14px;
    line-height: 1.3;
  }

  .bubble.md :global(h1) { font-size: 16px; }
  .bubble.md :global(ul),
  .bubble.md :global(ol) {
    margin: 4px 0 8px;
    padding-left: 20px;
  }

  .bubble.md :global(li) {
    margin: 2px 0;
  }

  .bubble.md :global(code) {
    font-family: ui-monospace, monospace;
    font-size: 12px;
    background: color-mix(in srgb, var(--fg) 8%, transparent);
    padding: 1px 4px;
    border-radius: 4px;
    overflow-wrap: anywhere;
  }

  .bubble.md :global(pre) {
    margin: 6px 0;
    padding: 8px;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: color-mix(in srgb, var(--fg) 5%, transparent);
    overflow-x: auto;
  }

  .bubble.md :global(pre code) {
    background: none;
    padding: 0;
  }

  .bubble.md :global(a) {
    color: var(--accent);
  }

  .bubble.md :global(blockquote) {
    margin: 6px 0;
    padding: 2px 10px;
    border-left: 3px solid var(--border);
    color: var(--muted);
  }

  .bubble.md :global(table) {
    border-collapse: collapse;
    margin: 6px 0;
    font-size: 12.5px;
  }

  .bubble.md :global(th),
  .bubble.md :global(td) {
    border: 1px solid var(--border);
    padding: 3px 8px;
    text-align: left;
  }

  .msg.user .bubble { background: var(--user-bubble); }

  /* A10: assistant prose gets a subtle fill so it reads differently from
     bordered tool cards. */
  .msg:not(.user) .bubble {
    background: var(--bg-subtle);
    border-color: transparent;
  }

  .errorline {
    color: var(--error);
    font-size: 12px;
    padding: 4px 8px;
    border: 1px solid var(--error);
    border-radius: 8px;
  }

  .tool {
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 6px 8px;
    font-size: 12px;
  }

  .tool.ok { border-left: 3px solid var(--success); }
  .tool.error { border-left: 3px solid var(--error); }
  .tool.denied { border-left: 3px solid var(--warn); }
  .tool.confirm { border-left: 3px solid var(--accent); }
  .tool.running { border-left: 3px solid var(--muted); }

  .tool-head {
    display: flex;
    gap: 6px;
    align-items: baseline;
  }

  .tool-name {
    font-weight: 600;
    font-family: ui-monospace, monospace;
    flex-shrink: 0;
  }

  .tool-args {
    color: var(--muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    flex: 1;
  }

  .tool-result {
    margin-top: 4px;
    color: var(--muted);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    max-height: 120px;
    overflow-y: auto;
  }

  .confirm { margin-top: 6px; }

  .confirm .row {
    display: flex;
    gap: 6px;
    margin-top: 6px;
  }

  .confirm button {
    padding: 4px 10px;
    border-radius: 6px;
    border: 1px solid var(--border);
    background: none;
  }

  .confirm .approve {
    background: var(--accent);
    color: var(--accent-fg);
    border-color: var(--accent);
  }

  .confirm .approve:hover:not(:disabled) {
    filter: brightness(1.08);
  }

  footer {
    display: flex;
    gap: 6px;
    padding: 8px;
    border-top: 1px solid var(--border);
    align-items: flex-end;
  }

  footer textarea {
    flex: 1;
    resize: none;
  }

  footer button {
    padding: 8px 14px;
    border-radius: 6px;
    border: 1px solid var(--border);
    background: var(--accent);
    color: var(--accent-fg);
  }

  footer button:hover:not(:disabled) {
    filter: brightness(1.08);
  }

  /* A3: emergency stop reads as stop, not as the primary action. */
  footer button.stop {
    background: none;
    color: var(--error);
    border-color: var(--error);
  }

  footer button.stop:hover:not(:disabled) {
    background: color-mix(in srgb, var(--error) 10%, transparent);
    filter: none;
  }

  footer button:disabled {
    opacity: 0.5;
    cursor: default;
  }
</style>