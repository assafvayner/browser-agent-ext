// In-browser inference (M6 / D19): @wllama/wllama — llama.cpp compiled to
// WebAssembly — runs GGUF models directly in the side panel page, so a model
// can run with no backend at all. The agent loop lives in this same page, so
// the runtime is a module-level singleton here (not the service worker: MV3
// SWs die after ~30s idle and a multi-GB wasm heap there is a bad idea).
//
// Scope of this slice: CPU wasm, streaming chat with tool-calling parity
// (wllama speaks the OpenAI dialect incl. streamed tool_calls deltas).
// WebGPU acceleration and model-file picker UI are deferred.

import type { ChatCompletionTool, Wllama } from '@wllama/wllama';
import type { ChatEvent, ProviderConfig, ToolCall } from '@/shared/types';
import { accumulateToolCallFragment, finalizeToolCalls } from './chat-accumulate';
import type { ChatRequest } from './providers';

/** Virtual provider id shown in the side panel provider selector. */
export const LOCAL_PROVIDER_ID = 'local';
/** Model id exposed once a GGUF is loaded. */
export const LOCAL_MODEL_ID = 'gguf-local';

export type LocalModelState =
  | { phase: 'idle' }
  | { phase: 'downloading'; loaded: number; total: number }
  | { phase: 'loading' }
  | { phase: 'ready'; modelName: string; gpu: boolean }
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
 * Context window for the in-browser model. wllama's default (1024) is far
 * below the agent's own footprint: system prompt + tool schemas alone are
 * ~2k tokens, which the backend rejects with exceed_context_size_error.
 * 4096 leaves room for tool results and a short reply on a 4B model without
 * pushing the KV cache past what the wasm heap can hold alongside the
 * weights on a CPU-only run.
 */
const LOCAL_N_CTX = 4096;

/**
 * The wasm runtime is opt-in packaging (D19): plain `pnpm build` ships
 * without it to keep artifacts small; `pnpm build:local-model` includes it.
 * Build-time constant (wxt.config.ts define) rather than a runtime HEAD
 * probe: a default build would otherwise log a failed-resource console error
 * on every boot just to learn what we already knew.
 */
export function localRuntimeBundled(): boolean {
  return __WASM_BUNDLED__;
}

/** Kept async for call-site stability (panel/options probe at mount). */
export async function localRuntimeAvailable(): Promise<boolean> {
  return localRuntimeBundled();
}

/**
 * Download (with progress + browser cache) and load a GGUF from `url`.
 * Concurrent calls share one load; a failed load resets to idle so the UI
 * can retry.
 */
export function loadLocalModel(url: string, opts: { webgpu?: boolean } = {}): Promise<void> {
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
        {
          suppressNativeLog: true,
          // wllama logs backend inference failures via logger().error with a
          // JSON payload; route its internal logging through labeled console
          // levels so app-level console-error checks stay meaningful.
          logger: {
            debug: (...a: unknown[]) => console.debug('[wllama]', ...a),
            log: (...a: unknown[]) => console.debug('[wllama]', ...a),
            warn: (...a: unknown[]) => console.warn('[wllama]', ...a),
            error: (...a: unknown[]) => console.warn('[wllama] (backend error)', ...a),
          },
        },
      );
      await w.loadModelFromUrl(url, {
        // Cache the multi-GB download in browser storage so repeat sessions
        // don't re-fetch it. If the cache backend is unavailable wllama
        // falls back to a fresh download.
        useCache: true,
        n_ctx: LOCAL_N_CTX,
        // wllama offloads all layers to WebGPU automatically when the browser
        // has it; n_gpu_layers=0 is the CPU-only escape hatch.
        n_gpu_layers: opts.webgpu === false ? 0 : 99999,
        progressCallback: ({ loaded, total }) => {
          if (state.phase === 'loading') return; // download done; init in progress
          if (total > 0 && loaded >= total) {
            setState({ phase: 'loading' });
          } else {
            setState({ phase: 'downloading', loaded, total });
          }
        },
      });
      wllama = w;
      const meta = w.getModelMetadata().meta ?? {};
      const nameFromUrl = decodeURIComponent(url.split('/').pop() ?? 'model');
      const gpu = opts.webgpu !== false && w.isSupportWebGPU();
      setState({ phase: 'ready', modelName: meta['general.name'] ?? nameFromUrl, gpu });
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

/**
 * Drop the loaded model. UI calls this on unload (guarded against running
 * runs by the caller). wllama's deterministic release is exit(): dropping the
 * JS reference alone leaks the multi-GB wasm heap (and WebGPU buffers).
 */
export function unloadLocalModel(): void {
  const w = wllama;
  wllama = null;
  setState({ phase: 'idle' });
  void w?.exit().catch(() => {
    /* instance already dead; nothing to free */
  });
}

/**
 * Reclaim the wllama GGUF cache (OPFS). 'Clear all local data' calls this:
 * chrome.storage.local.clear() cannot reach it, so a 2.5 GB model would
 * otherwise survive a full data wipe. Dynamic import keeps wllama out of
 * bundles that never touch the in-browser runtime.
 */
export async function clearLocalModelCache(): Promise<void> {
  const { CacheManager } = await import('@wllama/wllama');
  await new CacheManager().clear();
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
      ...(req.tools ? { tools: req.tools as ChatCompletionTool[] } : {}),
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
        accumulateToolCallFragment(toolCalls, tc);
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

  const calls = finalizeToolCalls(toolCalls);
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