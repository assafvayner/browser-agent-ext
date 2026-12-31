<script lang="ts">
import { onMount } from 'svelte';
import type { AppSettings, ChatMessage, ModelInfo, ProviderConfig } from '@/shared/types';
import { loadSettings, saveSettings } from '@/lib/settings';
import { chatStream, listModels, pickDefaultModel } from '@/lib/providers';

interface UiMessage extends ChatMessage {
  /** true while the assistant message is still streaming */
  streaming?: boolean;
  error?: boolean;
}

let settings = $state<AppSettings | null>(null);
let models = $state<ModelInfo[]>([]);
let modelsLoading = $state(false);
let modelError = $state('');
let selectedModel = $state('');
let messages = $state<UiMessage[]>([]);
let input = $state('');
let running = $state(false);
let abort: AbortController | null = null;

const SYSTEM_PROMPT =
  'You are Browser Agent Ext, an assistant running inside the user\'s Chrome browser. ' +
  'Be concise and helpful. (Browser control tools arrive in milestone M1/M2.)';

onMount(async () => {
  settings = await loadSettings();
  if (!settings.activeProviderId) {
    const first = settings.providers.find((p) => p.enabled && hasCredential(p));
    settings.activeProviderId = first?.id ?? settings.providers[0]?.id;
    await saveSettings(settings);
  }
  await refreshModels();
});

function hasCredential(p: ProviderConfig): boolean {
  return Boolean(p.apiKey || p.oauth?.accessToken);
}

function activeProvider(): ProviderConfig | undefined {
  return settings?.providers.find((p) => p.id === settings.activeProviderId);
}

async function refreshModels() {
  const provider = activeProvider();
  if (!provider || !settings) return;
  models = [];
  modelError = '';
  selectedModel = '';
  if (!hasCredential(provider)) {
    modelError = `${provider.name} needs a token/key — open settings.`;
    return;
  }
  modelsLoading = true;
  try {
    models = await listModels(provider);
    selectedModel = pickDefaultModel(models, settings.lastUsedModel[provider.id]) ?? '';
  } catch (err) {
    modelError = (err as Error).message;
  } finally {
    modelsLoading = false;
  }
}

function onProviderChange() {
  refreshModels();
}

function onModelChange() {
  if (!settings || !selectedModel) return;
  settings.lastUsedModel[settings.activeProviderId!] = selectedModel;
  saveSettings(settings);
}

async function send() {
  const provider = activeProvider();
  const text = input.trim();
  if (!provider || !text || running || !selectedModel || !settings) return;

  input = '';
  const history: ChatMessage[] = messages
    .filter((m) => !m.error)
    .map(({ role, content }) => ({ role, content }));
  const requestMessages: ChatMessage[] = [
    { role: 'system', content: SYSTEM_PROMPT },
    ...history,
    { role: 'user', content: text },
  ];
  messages = [...messages, { role: 'user', content: text }, { role: 'assistant', content: '', streaming: true }];
  running = true;
  abort = new AbortController();

  try {
    for await (const ev of chatStream({
      provider,
      model: selectedModel,
      messages: requestMessages,
      signal: abort.signal,
    })) {
      if (ev.type === 'delta') {
        const last = messages[messages.length - 1];
        last.content += ev.text;
        messages = messages; // trigger reactivity
      } else if (ev.type === 'error') {
        const last = messages[messages.length - 1];
        last.error = true;
        last.content = last.content || ev.message;
        messages = messages;
      }
      // tool_call events: handled from M1 (agent loop) onward.
    }
  } finally {
    const last = messages[messages.length - 1];
    if (last) last.streaming = false;
    messages = messages;
    running = false;
    abort = null;
    settings.lastUsedModel[provider.id] = selectedModel;
    saveSettings(settings);
  }
}

function stop() {
  abort?.abort();
}

function openSettings() {
  chrome.runtime.openOptionsPage?.();
}
</script>

<main>
  <header>
    <select onchange={onProviderChange} value={settings?.activeProviderId ?? ''}>
      {#each settings?.providers ?? [] as p (p.id)}
        <option value={p.id}>{p.name}{hasCredential(p) ? '' : ' (no key)'}</option>
      {/each}
    </select>
    <select onchange={onModelChange} value={selectedModel} disabled={modelsLoading || models.length === 0}>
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

  {#if modelError}
    <p class="error small">{modelError}</p>
  {/if}

  <section class="chat">
    {#if messages.length === 0}
      <p class="muted empty">
        Ask away. M0: streaming chat with open models via Hugging Face / OpenRouter /
        custom endpoints. Browser-control tools land in M1–M2.
      </p>
    {/if}
    {#each messages as m, i (i)}
      <div class="msg {m.role} {m.error ? 'error-msg' : ''}">
        <div class="bubble">{m.content}{#if m.streaming && !m.content}…{/if}</div>
      </div>
    {/each}
  </section>

  <footer>
    <textarea
      rows="2"
      placeholder="Message… (Enter to send, Shift+Enter for newline)"
      bind:value={input}
      disabled={running}
      onkeydown={(e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          send();
        }
      }}
    ></textarea>
    {#if running}
      <button onclick={stop}>Stop</button>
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
    background: none;
    border: 1px solid var(--border);
    border-radius: 6px;
  }

  .small {
    font-size: 12px;
    margin: 6px 8px 0;
  }

  .error {
    color: var(--error);
  }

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
  }

  .msg {
    display: flex;
  }

  .msg.user {
    justify-content: flex-end;
  }

  .bubble {
    max-width: 92%;
    padding: 8px 10px;
    border-radius: 10px;
    border: 1px solid var(--border);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }

  .msg.user .bubble {
    background: var(--user-bubble);
  }

  .error-msg .bubble {
    border-color: var(--error);
    color: var(--error);
  }

  .muted {
    color: var(--muted);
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
    color: #fff;
  }

  footer button:disabled {
    opacity: 0.5;
    cursor: default;
  }
</style>