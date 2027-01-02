<script lang="ts">
import { onMount } from 'svelte';
import type { AppSettings, ProviderConfig } from '@/shared/types';
import { loadSettings, saveSettings } from '@/lib/settings';
import { HF_OAUTH_CLIENT_ID, runDeviceFlow } from '@/lib/auth/hf-oauth';
import { applyTheme } from '@/lib/theme';
import { clearLocalModelCache, localRuntimeAvailable } from '@/lib/local-model';

let settings = $state<AppSettings | null>(null);
let loadError = $state('');
let saved = $state(false);
let saveError = $state('');
let signInState = $state<'idle' | 'waiting' | 'done' | 'error'>('idle');
let signInInfo = $state<{ userCode: string; verificationUri: string; expiresAt: number } | null>(null);
let signInError = $state('');
let abortSignIn: AbortController | null = null;
let dangerArmed = $state(false);
let dangerInput = $state('');
let copied = $state(false);
// Whether this build bundles the wasm runtime (opt-in packaging, D19b).
// false = default build: the in-browser section is greyed out and its
// controls disabled rather than offering configuration that can't work.
let runtimePresent = $state<boolean | null>(null);

onMount(async () => {
  runtimePresent = await localRuntimeAvailable();
  try {
    settings = await loadSettings();
  } catch (err) {
    console.error('[browser-agent-ext] settings load failed:', err);
    loadError = String((err as Error)?.message ?? err);
  }
});

async function persist() {
  if (!settings) return;
  try {
    await saveSettings(settings);
    saveError = '';
    saved = true;
    setTimeout(() => (saved = false), 1500);
  } catch (err) {
    console.error('[browser-agent-ext] settings save failed:', err);
    saveError = String((err as Error)?.message ?? err);
  }
}

async function useDefaults() {
  const { DEFAULT_SETTINGS } = await import('@/shared/types');
  settings = structuredClone(DEFAULT_SETTINGS);
  loadError = '';
  await persist();
}

function addCustomProvider() {
  if (!settings) return;
  // M4 fix: collision-free id (count-based ids collide after deletion).
  const id = `custom-${Date.now().toString(36)}`;
  settings.providers = [
    ...settings.providers,
    { id, kind: 'openai-compat', name: 'Local / custom endpoint', baseUrl: 'http://localhost:11434/v1', enabled: true },
  ];
  persist();
}

function removeProvider(id: string) {
  if (!settings) return;
  settings.providers = settings.providers.filter((p) => p.id !== id);
  // Round-7 hunt (ui F4 / data F3): removing the ACTIVE provider left a
  // dangling id — blank selector, send disabled, no recovery path.
  if (settings.activeProviderId === id) {
    settings.activeProviderId = settings.providers[0]?.id;
  }
  persist();
}

async function signInWithHf() {
  signInState = 'waiting';
  signInError = '';
  signInInfo = null;
  abortSignIn = new AbortController();
  try {
    const token = await runDeviceFlow(
      (info) => {
        signInInfo = info;
        // RFC 8628: HF returns no verification_uri_complete, so there is no
        // standard way to prefill the code on their page. Best client-side
        // courtesy: copy it to the clipboard so the user pastes instead of
        // types. (If clipboard write fails — e.g. transient activation lost —
        // the manual Copy button remains.)
        void navigator.clipboard
          ?.writeText(info.userCode)
          .then(() => {
            copied = true;
            setTimeout(() => (copied = false), 3000);
          })
          .catch(() => {});
        chrome.tabs.create({ url: info.verificationUri, active: true });
      },
      HF_OAUTH_CLIENT_ID || undefined,
      undefined,
      abortSignIn.signal,
    );
    const hf = settings!.providers.find((p) => p.id === 'huggingface');
    if (hf) {
      hf.oauth = {
        accessToken: token.accessToken,
        expiresAt: token.expiresAt,
        scope: token.scope,
        refreshToken: token.refreshToken,
      };
      hf.authMode = 'oauth';
    }
    await persist();
    signInState = 'done';
  } catch (err) {
    signInError = (err as Error).message;
    signInState = 'error';
  } finally {
    abortSignIn = null;
  }
}

function cancelSignIn() {
  abortSignIn?.abort();
  signInState = 'idle';
  signInInfo = null;
}

function copyCode(code: string) {
  void navigator.clipboard?.writeText(code).then(() => {
    copied = true;
    setTimeout(() => (copied = false), 3000);
  });
}

function onDangerToggle(e: Event) {
  const cb = e.currentTarget as HTMLInputElement;
  if (!settings) return;
  if (cb.checked && !settings.dangerMode) {
    // M2 fix: type-to-confirm gate (DESIGN §6), not a bare window.confirm.
    cb.checked = false;
    dangerArmed = true;
    dangerInput = '';
    return;
  }
  settings.dangerMode = cb.checked;
  if (!cb.checked) dangerArmed = false;
  persist();
}

function confirmDanger() {
  if (!settings || dangerInput.trim() !== 'ENABLE') return;
  settings.dangerMode = true;
  dangerArmed = false;
  dangerInput = '';
  persist();
}

async function clearAllData() {
  if (!confirm('Clear ALL local data (conversations, settings, cached fetches, cached model files)? This cannot be undone.')) return;
  // Round-7 hunt (data F5): the wllama GGUF cache lives in OPFS, outside
  // chrome.storage.local — reclaim it or "clear all" is a lie.
  try {
    await clearLocalModelCache();
  } catch {
    /* cache backend unavailable; nothing to reclaim */
  }
  await chrome.storage.local.clear();
  location.reload();
}
</script>

<main>
  <header class="page-head">
    <h1>Browser Agent Ext</h1>
    <p class="muted">Settings are stored locally in your browser. Nothing is sent anywhere except your chosen model provider.</p>
  </header>

  {#if loadError}
    <section class="card error-card">
      <p class="error">Failed to load settings: {loadError}</p>
      <p class="muted small">
        Environment: chrome={typeof chrome}, storage={typeof chrome !== 'undefined' ? typeof chrome.storage : 'n/a'},
        url={typeof location !== 'undefined' ? location.href : 'n/a'}<br />
        This usually means the page is not running as part of the extension
        (e.g. opened from the filesystem), or extension storage is unavailable.
        Try reloading the extension at chrome://extensions and reopening settings.
      </p>
      <button onclick={useDefaults}>Continue with defaults</button>
    </section>
  {/if}

  {#if settings}
    {#each settings.providers as p (p.id)}
      <section class="card">
        <div class="card-head">
          <input class="name" bind:value={p.name} onchange={persist} aria-label="Provider name" />
          <span class="badge">{p.kind}</span>
          {#if p.kind === 'openai-compat'}
            <button class="danger-link" onclick={() => removeProvider(p.id)}>Remove</button>
          {/if}
        </div>

        <label>
          <span>Base URL</span>
          <input type="text" bind:value={p.baseUrl} onchange={persist} />
        </label>

        {#if p.kind === 'huggingface'}
          <div class="auth-box">
            {#if p.oauth?.accessToken}
              <p class="status ok">
                ✓ Signed in with Hugging Face OAuth{p.oauth.expiresAt
                  ? ` — token expires ${new Date(p.oauth.expiresAt).toLocaleString()}`
                  : ''}.
              </p>
            {:else}
              <p class="status">Not signed in yet.</p>
            {/if}

            {#if signInState === 'waiting'}
              <div class="device-flow">
                <p class="flow-step"><strong>1.</strong> The verification page opened in a new tab
                  {#if signInInfo}(<a href={signInInfo.verificationUri} target="_blank" rel="noreferrer">open again</a>){/if}.
                </p>
                <p class="flow-step">
                  <strong>2.</strong> Enter this code: <strong class="code">{signInInfo?.userCode ?? '…'}</strong>
                  {#if signInInfo}
                    <button class="copy-btn" onclick={() => copyCode(signInInfo.userCode)}>
                      {copied ? 'Copied ✓' : 'Copy'}
                    </button>
                  {/if}
                </p>
                <p class="muted small">
                  {copied ? 'Code copied to clipboard — paste it on the HF page.' : 'Waiting for you to approve…'}
                </p>
                <button class="ghost" onclick={cancelSignIn}>Cancel</button>
              </div>
            {:else}
              <div class="row">
                <button class="primary" onclick={signInWithHf}>Sign in with Hugging Face</button>
                {#if !HF_OAUTH_CLIENT_ID}
                  <span class="muted small">needs OAuth client id — see docs/hf-oauth-setup.md</span>
                {/if}
              </div>
            {/if}
            {#if signInState === 'error'}
              <p class="error small">{signInError}</p>
            {/if}
          </div>

          <label>
            <span>…or paste an HF token (fine-grained or classic)</span>
            <input type="password" bind:value={p.apiKey} onchange={persist} placeholder="hf_…" autocomplete="off" />
          </label>
        {:else}
          <label>
            <span>API key{p.kind === 'openai-compat' ? ' (optional for local servers)' : ''}</span>
            <input type="password" bind:value={p.apiKey} onchange={persist} autocomplete="off" />
          </label>
          {#if p.kind === 'openai-compat' && !p.apiKey}
            <span class="muted small">
              No key set — requests will be unauthenticated (fine for llama.cpp,
              Ollama, vLLM on your network).
            </span>
          {:else if p.kind !== 'openai-compat' && !p.apiKey}
            <span class="error small">
              This provider requires a key — requests will fail without one.
            </span>
          {/if}
          {#if p.kind === 'openai-compat'}
            <label>
              <span>Model ids (comma-separated; leave empty to fetch from /models)</span>
              <input
                type="text"
                value={p.models?.join(', ') ?? ''}
                onchange={(e) => {
                  const v = (e.currentTarget as HTMLInputElement).value.trim();
                  p.models = v ? v.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
                  persist();
                }}
              />
            </label>
          {/if}
        {/if}
      </section>
    {/each}

    <section class="card">
      <div class="card-head"><h2>Custom endpoints</h2></div>
      <button onclick={addCustomProvider}>+ Add OpenAI-compatible endpoint</button>
      <p class="muted small">
        Works with Ollama, vLLM, llama.cpp server, LM Studio, etc. Type the URL explicitly —
        no localhost auto-detection.
      </p>
    </section>

    <section class="card {runtimePresent === false ? 'card-off' : ''}">
      <div class="card-head"><h2>In-browser model (experimental)</h2></div>
      {#if runtimePresent === false}
        <p class="error small">
          This build does not include the in-browser runtime — configuration
          is disabled. Rebuild with <code>pnpm build:local-model</code> to
          enable it.
        </p>
      {/if}
      <p class="muted small">
        Run a GGUF model with llama.cpp compiled to WebAssembly, inside the
        side panel — no backend, no API, no data leaving your machine.
      </p>
      <label class="inline">
        <span>Enable in-browser inference</span>
        <input
          type="checkbox"
          disabled={runtimePresent === false}
          checked={settings.localModel.enabled}
          onchange={(e) => {
            settings.localModel.enabled = (e.currentTarget as HTMLInputElement).checked;
            persist();
          }}
        />
      </label>
      <label class="inline">
        <span>Use WebGPU acceleration (off = CPU only)</span>
        <input
          type="checkbox"
          disabled={runtimePresent === false}
          checked={settings.localModel.webgpu}
          onchange={(e) => {
            settings.localModel.webgpu = (e.currentTarget as HTMLInputElement).checked;
            persist();
          }}
        />
      </label>
      <label>
        <span>GGUF model URL (direct file download)</span>
        <input
          type="text"
          disabled={runtimePresent === false}
          value={settings.localModel.url}
          onchange={(e) => {
            settings.localModel.url = (e.currentTarget as HTMLInputElement).value;
            persist();
          }}
          spellcheck="false"
        />
      </label>
      <p class="muted small">
        Once enabled, the side panel shows a “Download &amp; load” button for
        it (~2.5 GB for the default Qwen3-4B Q4_K_M; cached by the browser
        afterwards). Pick the “🖥 In-browser model” provider in the panel’s
        selector to chat with it once loaded. Closing the side panel unloads
        the model from memory.
      </p>
      <p class="muted small">
        Experimental packaging: the wasm runtime is excluded from default
        builds. If loading reports “not included in this build”, rebuild with
        <code>pnpm build:local-model</code>.
      </p>
    </section>

    <section class="card">
      <div class="card-head"><h2>Appearance</h2></div>
      <label class="inline">
        <span>Theme</span>
        <select
          value={settings.theme}
          onchange={(e) => {
            const v = (e.currentTarget as HTMLSelectElement).value as 'system' | 'light' | 'dark';
            settings.theme = v;
            applyTheme(v); // live preview on this page
            persist();
          }}
        >
          <option value="system">System (match browser/OS)</option>
          <option value="light">Light</option>
          <option value="dark">Dark</option>
        </select>
      </label>
    </section>

    <section class="card">
      <div class="card-head"><h2>Agent behavior</h2></div>
      <label class="inline">
        <span>Max steps per run</span>
        <input
          class="narrow"
          type="number"
          min="1"
          max="200"
          value={settings.maxSteps}
          onchange={(e) => {
            settings.maxSteps = Number((e.currentTarget as HTMLInputElement).value) || 50;
            persist();
          }}
        />
      </label>

      <div class="danger-zone">
        <label class="inline toggle">
          <input type="checkbox" checked={settings.dangerMode} onchange={onDangerToggle} />
          <span>
            <strong>⚠ Dangerously skip permissions</strong><br />
            <span class="muted small">
              Bypasses confirmation prompts only. The denylist and target-tab scoping still
              apply. Every action is still shown in the timeline.
            </span>
          </span>
        </label>
        {#if dangerArmed}
          <div class="danger-confirm">
            <p>Type <strong>ENABLE</strong> to turn on danger mode:</p>
            <div class="row">
              <input type="text" bind:value={dangerInput} placeholder="ENABLE"
                onkeydown={(e) => e.key === 'Enter' && confirmDanger()} />
              <button class="primary danger-btn" disabled={dangerInput.trim() !== 'ENABLE'} onclick={confirmDanger}>Enable</button>
              <button class="ghost" onclick={() => { dangerArmed = false; dangerInput = ''; }}>Cancel</button>
            </div>
          </div>
        {/if}
      </div>
    </section>

    <section class="card">
      <div class="card-head"><h2>Data</h2></div>
      <p class="muted small">
        Keys and tokens are stored in <code>chrome.storage.local</code> — unencrypted, on this
        device only. Conversations and fetched documents are local too.
      </p>
      <button class="danger-link" onclick={clearAllData}>Clear all local data…</button>
    </section>

    {#if saved}
      <p class="saved">Saved ✓</p>
    {/if}
    {#if saveError}
      <p class="error">Failed to save settings: {saveError}</p>
    {/if}
  {/if}
</main>

<style>
  main {
    max-width: 680px;
    margin: 32px auto;
    padding: 0 20px 60px;
  }

  .page-head h1 {
    font-size: 22px;
    margin: 0 0 4px;
  }

  .page-head p {
    margin: 0 0 20px;
  }

  /* Greyed-out card: in-browser section on builds without the wasm runtime. */
  .card-off {
    opacity: 0.55;
  }

  .card {
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 18px;
    margin-bottom: 16px;
    display: flex;
    flex-direction: column;
    gap: 12px;
    background: color-mix(in srgb, var(--bg) 96%, var(--fg));
  }

  .card-head {
    display: flex;
    gap: 10px;
    align-items: center;
  }

  .card-head h2 {
    font-size: 15px;
    margin: 0;
  }

  .name {
    flex: 1;
    font-weight: 600;
    font-size: 15px;
  }

  .badge {
    font-size: 11px;
    color: var(--muted);
    border: 1px solid var(--border);
    border-radius: 999px;
    padding: 2px 10px;
    white-space: nowrap;
  }

  label {
    display: flex;
    flex-direction: column;
    gap: 5px;
    font-size: 13px;
    color: var(--muted);
  }

  label.inline {
    flex-direction: row;
    align-items: center;
    gap: 10px;
    color: var(--fg);
  }

  label input {
    width: 100%;
  }

  label.inline input.narrow {
    width: 90px;
  }

  .row {
    display: flex;
    gap: 8px;
    align-items: center;
    flex-wrap: wrap;
  }

  button {
    padding: 8px 14px;
    border-radius: 6px;
    border: 1px solid var(--border);
    background: var(--bg);
    color: var(--fg);
  }

  button:hover:not(:disabled) {
    filter: brightness(0.97);
  }

  button.primary {
    background: var(--accent);
    border-color: var(--accent);
    color: var(--accent-fg);
    font-weight: 600;
  }

  button.primary:hover:not(:disabled) {
    filter: brightness(1.08);
  }

  button.primary:disabled {
    opacity: 0.5;
  }

  button.ghost {
    background: none;
    border-color: transparent;
    color: var(--muted);
  }

  .danger-link {
    background: none;
    border: none;
    color: var(--error);
    padding: 4px 6px;
    font-size: 13px;
  }

  .muted { color: var(--muted); }
  .small { font-size: 12px; }
  .error { color: var(--error); }

  .error-card {
    border-color: var(--error);
  }

  .auth-box {
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 12px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .status { margin: 0; font-size: 13px; }
  .status.ok { color: var(--success); }

  .device-flow {
    border-top: 1px dashed var(--border);
    padding-top: 10px;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .flow-step { margin: 0; font-size: 13px; }

  .code {
    font-family: ui-monospace, monospace;
    font-size: 18px;
    letter-spacing: 2px;
  }

  .copy-btn {
    margin-left: 10px;
    padding: 3px 10px;
    font-size: 12px;
    border-radius: 6px;
    border: 1px solid var(--border);
    background: var(--bg);
    vertical-align: middle;
  }

  .danger-zone {
    border-top: 1px solid var(--border);
    padding-top: 12px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .toggle {
    align-items: flex-start;
  }

  .toggle input {
    width: auto;
    margin-top: 3px;
  }

  .danger-confirm {
    border: 1px solid var(--error);
    border-radius: 10px;
    padding: 12px;
  }

  .danger-confirm p { margin: 0 0 8px; font-size: 13px; }

  .danger-btn {
    background: var(--error);
    border-color: var(--error);
  }

  .saved {
    color: var(--success);
    font-size: 13px;
    margin: 0;
  }

  code {
    font-size: 12px;
    background: color-mix(in srgb, var(--fg) 8%, transparent);
    padding: 1px 5px;
    border-radius: 4px;
  }
</style>