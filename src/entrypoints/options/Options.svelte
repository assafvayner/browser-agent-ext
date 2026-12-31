<script lang="ts">
import { onMount } from 'svelte';
import type { AppSettings, ProviderConfig } from '@/shared/types';
import { loadSettings, saveSettings } from '@/lib/settings';
import { HF_OAUTH_CLIENT_ID, runDeviceFlow } from '@/lib/auth/hf-oauth';

let settings = $state<AppSettings | null>(null);
let loadError = $state('');
let saved = $state(false);
let signInState = $state<'idle' | 'waiting' | 'done' | 'error'>('idle');
let signInInfo = $state<{ userCode: string; verificationUri: string } | null>(null);
let signInError = $state('');
let abortSignIn: AbortController | null = null;

onMount(async () => {
  try {
    settings = await loadSettings();
  } catch (err) {
    console.error('[browser-agent-ext] settings load failed:', err);
    loadError = String((err as Error)?.message ?? err);
  }
});

async function useDefaults() {
  const { DEFAULT_SETTINGS } = await import('@/shared/types');
  settings = structuredClone(DEFAULT_SETTINGS);
  loadError = '';
  await persist();
}

async function persist() {
  if (!settings) return;
  await saveSettings(settings);
  saved = true;
  setTimeout(() => (saved = false), 1500);
}

function addCustomProvider() {
  if (!settings) return;
  const n = settings.providers.filter((p) => p.kind === 'openai-compat').length + 1;
  settings.providers = [
    ...settings.providers,
    {
      id: `custom-${n}`,
      kind: 'openai-compat',
      name: `Local / custom ${n}`,
      baseUrl: 'http://localhost:11434/v1',
      enabled: true,
    },
  ];
  persist();
}

function removeProvider(id: string) {
  if (!settings) return;
  settings.providers = settings.providers.filter((p) => p.id !== id);
  persist();
}

async function signInWithHf() {
  signInState = 'waiting';
  signInError = '';
  signInInfo = null;
  abortSignIn = new AbortController();
  try {
    const token = await runDeviceFlow(
      (info) => (signInInfo = info),
      HF_OAUTH_CLIENT_ID || undefined,
      undefined,
      abortSignIn.signal,
    );
    const hf = settings!.providers.find((p) => p.id === 'huggingface')!;
    hf.oauth = {
      accessToken: token.accessToken,
      expiresAt: token.expiresAt,
      scope: token.scope,
      refreshToken: token.refreshToken,
    };
    hf.authMode = 'oauth';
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
}
</script>

<main>
  <h1>Browser Agent Ext — Settings</h1>

  {#if loadError}
    <section class="card">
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
  {:else if !settings}
    <p>Loading…</p>
  {/if}

  {#if settings}
    {#each settings.providers as p (p.id)}
      <section class="card">
        <div class="row">
          <input class="name" bind:value={p.name} onchange={persist} />
          <span class="badge">{p.kind}</span>
          {#if p.kind === 'openai-compat'}
            <button class="danger" onclick={() => removeProvider(p.id)}>Remove</button>
          {/if}
        </div>

        <label>
          Base URL
          <input type="text" bind:value={p.baseUrl} onchange={persist} />
        </label>

        {#if p.kind === 'huggingface'}
          <div class="hf-auth">
            <p class="muted">
              {#if p.oauth?.accessToken}
                Signed in with Hugging Face OAuth{p.oauth.expiresAt
                  ? ` (expires ${new Date(p.oauth.expiresAt).toLocaleString()})`
                  : ''}.
              {:else}
                No Hugging Face credential yet.
              {/if}
            </p>
            {#if signInState === 'waiting'}
              <div class="device-flow">
                {#if signInInfo}
                  <p>
                    1. Visit <a href={signInInfo.verificationUri} target="_blank" rel="noreferrer">{signInInfo.verificationUri}</a><br />
                    2. Enter code: <strong class="code">{signInInfo.userCode}</strong>
                  </p>
                  <p class="muted">Waiting for you to approve…</p>
                {:else}
                  <p class="muted">Requesting device code…</p>
                {/if}
                <button onclick={cancelSignIn}>Cancel</button>
              </div>
            {:else}
              <div class="row">
                <button onclick={signInWithHf}>Sign in with Hugging Face</button>
                {#if !HF_OAUTH_CLIENT_ID}
                  <span class="muted small">(needs OAuth client id — see docs/hf-oauth-setup.md)</span>
                {/if}
              </div>
            {/if}
            {#if signInState === 'error'}
              <p class="error small">{signInError}</p>
            {/if}
          </div>

          <label>
            …or paste an HF token (fine-grained or classic)
            <input type="password" bind:value={p.apiKey} onchange={persist} placeholder="hf_…" />
          </label>
        {:else}
          <label>
            API key {p.kind === 'openai-compat' ? '(optional for local servers)' : ''}
            <input type="password" bind:value={p.apiKey} onchange={persist} />
          </label>
          {#if p.kind === 'openai-compat'}
            <label>
              Model ids (comma-separated; leave empty to fetch from /models)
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
      <button onclick={addCustomProvider}>+ Add custom OpenAI-compatible endpoint</button>
      <p class="muted small">
        Works with Ollama, vLLM, llama.cpp server, LM Studio, etc. Type the URL explicitly —
        no localhost auto-detection.
      </p>
    </section>

    <section class="card">
      <h2>Agent</h2>
      <label>
        Max steps per run
        <input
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
      <label class="danger-toggle">
        <input
          type="checkbox"
          checked={settings.dangerMode}
          onchange={(e) => {
            const cb = e.currentTarget as HTMLInputElement;
            if (cb.checked && !confirm('Danger mode: the agent will act WITHOUT confirmations.\n\nThe denylist and target-tab scoping still apply.\n\nEnable?')) {
              cb.checked = false;
              return;
            }
            settings.dangerMode = cb.checked;
            persist();
          }}
        />
        <span>
          <strong>⚠ Dangerously skip permissions</strong><br />
          <span class="muted small">
            Bypasses confirmation prompts only. Denylist and target-tab scoping still apply.
            Every action is still shown in the timeline.
          </span>
        </span>
      </label>
    </section>

    {#if saved}
      <p class="saved">Saved ✓</p>
    {/if}
  {/if}
</main>

<style>
  main {
    max-width: 640px;
    margin: 24px auto;
    padding: 0 16px;
  }

  h1 {
    font-size: 20px;
  }

  .card {
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 14px;
    margin-bottom: 14px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .row {
    display: flex;
    gap: 8px;
    align-items: center;
  }

  .name {
    flex: 1;
    font-weight: 600;
  }

  .badge {
    font-size: 11px;
    color: var(--muted);
    border: 1px solid var(--border);
    border-radius: 999px;
    padding: 2px 8px;
  }

  label {
    display: flex;
    flex-direction: column;
    gap: 4px;
    font-size: 13px;
    color: var(--muted);
  }

  label input {
    width: 100%;
  }

  .muted {
    color: var(--muted);
  }

  .small {
    font-size: 12px;
  }

  .error {
    color: var(--error);
  }

  .danger {
    border: 1px solid var(--border);
    border-radius: 6px;
    background: none;
    color: var(--error);
    padding: 4px 10px;
  }

  button {
    padding: 7px 12px;
    border-radius: 6px;
    border: 1px solid var(--border);
  }

  .code {
    font-family: ui-monospace, monospace;
    font-size: 18px;
    letter-spacing: 2px;
  }

  .device-flow {
    border: 1px dashed var(--border);
    border-radius: 8px;
    padding: 10px;
  }

  .saved {
    color: green;
  }

  h2 {
    font-size: 15px;
    margin: 0;
  }

  .danger-toggle {
    flex-direction: row;
    align-items: flex-start;
    gap: 10px;
  }

  .danger-toggle input {
    width: auto;
    margin-top: 3px;
  }
</style>