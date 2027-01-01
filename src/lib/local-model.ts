// In-browser inference (M6 / D19): @wllama/wllama — llama.cpp compiled to
// WebAssembly — runs GGUF models directly in the side panel page, so a model
// can run with no backend at all. The agent loop lives in this same page, so
// the runtime is a module-level singleton here (not the service worker: MV3
// SWs die after ~30s idle and a multi-GB wasm heap there is a bad idea).
//
// Scope of this slice: CPU wasm, streaming chat with tool-calling parity
// (wllama speaks the OpenAI dialect incl. streamed tool_calls deltas).
// WebGPU acceleration and model-file picker UI are deferred.

import type { Wllama } from '@wllama/wllama';
import type { ChatEvent, ProviderConfig, ToolCall } from '@/shared/types';
import type { ChatRequest } from './providers';

/** Virtual provider id shown in the side panel provider selector. */
export const LOCAL_PROVIDER_ID = 'local';
/** Model id exposed once a GGUF is loaded. */
export const LOCAL_MODEL_ID = 'gguf-local';

export type LocalModelState =
  | { phase: 'idle' }
  | { phase: 'downloading'; loaded: number; total: number }
  | { phase: 'loading' }
  | { phase: 'ready'; modelName: string }
  | { phase: 'error'; message: string };

let state: LocalModelState = { phase: 'idle' };
let wllama: Wllama | null = null;
let loadPromise: Promise<void> | null = null;

const listeners = new Set<(s: LocalModelState) => void>();

export function getLocalModelState(): LocalModelState {
  return state;
}

export function onLocalModelState(fn: (s: LocalModelState) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function setState(next: LocalModelState): void {
  state = next;
  for (const fn of listeners) fn(state);
}

export function isLocalReady(): boolean {
  return Boolean(wllama?.isModelLoaded());
}

const WASM_URL = 'wasm/wllama.wasm';

/**
 * The wasm runtime is opt-in packaging (D19): plain `pnpm build` ships
 * without it to keep artifacts small; `pnpm build:local-model` includes it.
 * Probe before importing anything so a default build fails with a clear
 * message instead of a module-load error.
 */
export async function localRuntimeAvailable(): Promise<boolean> {
  try {
    const res = await fetch(chrome.runtime.getURL(WASM_URL), { method: 'HEAD' });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Download (with progress + browser cache) and load a GGUF from `url`.
 * Concurrent calls share one load; a failed load resets to idle so the UI
 * can retry.
 */
export function loadLocalModel(url: string): Promise<void> {
  if (wllama?.isModelLoaded()) return Promise.resolve();
  if (loadPromise) return loadPromise;

  loadPromise = (async () => {
    if (!(await localRuntimeAvailable())) {
      const msg =
        'In-browser runtime is not included in this build. Rebuild with `pnpm build:local-model` to bundle the wasm runtime.';
      setState({ phase: 'error', message: msg });
      throw new Error(msg);
    }
    setState({ phase: 'downloading', loaded: 0, total: 0 });
    try {
      // Lazy import: the wllama JS chunk is only pulled in when the user
      // actually opts into a model, keeping the default panel bundle lean.
      const { Wllama: WllamaCtor } = await import('@wllama/wllama');
      const w = new WllamaCtor(
        // Bundled next to the panel page; extension pages can't reach
        // node_modules at runtime.
        { default: chrome.runtime.getURL(WASM_URL) },
        { suppressNativeLog: true },
      );
      await w.loadModelFromUrl(url, {
        // Cache the multi-GB download in browser storage so repeat sessions
        // don't re-fetch it. If the cache backend is unavailable wllama
        // falls back to a fresh download.
        useCache: true,
        progressCallback: ({ loaded, total }) => {
          if (state.phase === 'downloading') {
            setState({ phase: 'downloading', loaded, total });
          }
        },
      });
      wllama = w;
      const meta = w.getModelMetadata().meta ?? {};
      const nameFromUrl = decodeURIComponent(url.split('/').pop() ?? 'model');
      setState({ phase: 'ready', modelName: meta['general.name'] ?? nameFromUrl });
    } catch (err) {
      wllama = null;
      setState({ phase: 'error', message: (err as Error)?.message ?? String(err) });
      throw err;
    } finally {
      loadPromise = null;
    }
  })();
  return loadPromise;
}

/** Drop the loaded model (frees the wasm heap). UI calls this on unload. */
export function unloadLocalModel(): void {
  wllama = null;
  setState({ phase: 'idle' });
}

interface WllamaToolDelta {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

/**
 * Same ChatEvent contract as providers.chatStream, so the agent loop treats
 * a local model exactly like a remote one — including streamed tool-call
 * accumulation and abort handling.
 */
export async function* localChatStream(
  req: ChatRequest,
): AsyncGenerator<ChatEvent> {
  const w = wllama;
  if (!w || !w.isModelLoaded()) {
    yield { type: 'error', message: 'In-browser model is not loaded yet.' };
    return;
  }

  const toolCalls = new Map<number, ToolCall>();
  let finishReason: string | undefined;

  try {
    const stream = await w.createChatCompletion({
      messages: req.messages as Parameters<typeof w.createChatCompletion>[0]['messages'],
      stream: true,
      ...(req.tools ? { tools: req.tools as never } : {}),
      ...(req.maxTokens ? { max_tokens: req.maxTokens } : {}),
      ...(req.signal ? { abortSignal: req.signal } : {}),
    });
    for await (const chunk of stream) {
      const choice = chunk.choices?.[0];
      if (!choice) continue;
      if (choice.finish_reason) finishReason = choice.finish_reason;
      const delta = choice.delta;
      if (delta?.content) {
        yield { type: 'delta', text: delta.content };
      }
      for (const tc of (delta?.tool_calls ?? []) as WllamaToolDelta[]) {
        const idx = tc.index ?? 0;
        const cur =
          toolCalls.get(idx) ??
          ({ id: '', type: 'function', function: { name: '', arguments: '' } } as ToolCall);
        if (tc.id) cur.id = tc.id;
        if (tc.function?.name) cur.function.name += tc.function.name;
        if (tc.function?.arguments) cur.function.arguments += tc.function.arguments;
        toolCalls.set(idx, cur);
      }
    }
  } catch (err) {
    if ((err as Error)?.name === 'AbortError') {
      yield { type: 'done', finishReason: 'aborted' };
      return;
    }
    yield { type: 'error', message: `Local model error: ${(err as Error)?.message ?? err}` };
    return;
  }

  const calls = [...toolCalls.values()].filter((c) => c.function.name);
  yield { type: 'done', finishReason, toolCalls: calls.length > 0 ? calls : undefined };
}

/** Virtual provider entry so the selector/loop can treat the local model
 *  like any other provider. `kind` is openai-compat purely because the loop
 *  dispatches on provider presence; nothing here speaks HTTP. */
export const LOCAL_PROVIDER_CONFIG: ProviderConfig = {
  id: LOCAL_PROVIDER_ID,
  kind: 'openai-compat',
  name: 'In-browser model',
  baseUrl: '',
  enabled: true,
};