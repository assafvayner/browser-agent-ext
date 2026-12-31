import type { ChatEvent, ChatMessage, ModelInfo, ProviderConfig, ToolCall } from '@/shared/types';
import { getCredential } from './settings';
import { parseSse } from './sse';

/**
 * OpenAI-compatible chat adapter. All supported providers (HF router,
 * OpenRouter, custom endpoints) speak this dialect, so one implementation
 * covers them all (DESIGN §3).
 */

function authHeaders(provider: ProviderConfig): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const cred = getCredential(provider);
  if (cred) headers['Authorization'] = `Bearer ${cred}`;
  if (provider.kind === 'openrouter') {
    // Optional attribution headers; harmless if ignored.
    headers['HTTP-Referer'] = 'https://github.com/assafvayner/browser-agent-ext';
    headers['X-Title'] = 'Browser Agent Ext';
  }
  return headers;
}

function trimBase(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '');
}

/* ---------------- model catalog ---------------- */

/** Raw shapes seen in the wild; we parse defensively. */
interface RawModel {
  id?: string;
  name?: string;
  canonical_slug?: string;
  context_length?: number;
  supported_parameters?: string[];
  architecture?: { input_modalities?: string[] };
  providers?: Array<{
    status?: string;
    supports_tools?: boolean;
    context_length?: number;
  }>;
}

/**
 * List models from a /models endpoint. Handles both the HF router schema
 * (per-provider `supports_tools`, `architecture.input_modalities`) and the
 * OpenAI/OpenRouter schema (`supported_parameters`). Falls back to
 * provider.models when configured.
 */
export async function listModels(provider: ProviderConfig): Promise<ModelInfo[]> {
  if (provider.models && provider.models.length > 0) {
    return provider.models.map((id) => ({ id }));
  }
  const res = await fetch(`${trimBase(provider.baseUrl)}/models`, {
    headers: authHeaders(provider),
  });
  if (!res.ok) {
    throw new Error(`List models failed: ${res.status} ${res.statusText}`);
  }
  const body = (await res.json()) as { data?: RawModel[] };
  return (body.data ?? [])
    .map(parseModel)
    .filter((m): m is ModelInfo => m !== null);
}

function parseModel(m: RawModel): ModelInfo | null {
  const id = m.id ?? m.canonical_slug ?? m.name;
  if (!id) return null;

  let tools: boolean | undefined;
  let contextLength = m.context_length;
  let vision: boolean | undefined;

  if (Array.isArray(m.providers) && m.providers.length > 0) {
    // HF router schema: tool support per provider; use live providers.
    const live = m.providers.filter((p) => p.status === undefined || p.status === 'live');
    const pool = live.length > 0 ? live : m.providers;
    tools = pool.some((p) => p.supports_tools === true) || undefined;
    contextLength =
      contextLength ?? (Math.max(...pool.map((p) => p.context_length ?? 0), 0) || undefined);
  } else if (Array.isArray(m.supported_parameters)) {
    // OpenAI/OpenRouter schema.
    const params = m.supported_parameters;
    tools =
      params.includes('tools') || params.includes('tool_choice') ? true : undefined;
  }

  if (Array.isArray(m.architecture?.input_modalities)) {
    vision = m.architecture.input_modalities!.includes('image') || undefined;
  }

  return { id, tools, vision, contextLength };
}

/**
 * Default-model rule (D18): last-used model if still in the catalog,
 * otherwise the most popular / first tool-capable chat model, deterministic.
 * No hardcoded model names.
 */
export function pickDefaultModel(models: ModelInfo[], lastUsed?: string): string | undefined {
  if (models.length === 0) return undefined;
  if (lastUsed && models.some((m) => m.id === lastUsed)) return lastUsed;
  const toolCapable = models.filter((m) => m.tools !== false);
  const pool = toolCapable.length > 0 ? toolCapable : models;
  // No reliable popularity signal in the catalog; use catalog order
  // (HF router returns its preferred ordering). First entry = "most popular" proxy.
  return pool[0]?.id;
}

/* ---------------- chat streaming ---------------- */

export interface ChatRequest {
  provider: ProviderConfig;
  model: string;
  messages: ChatMessage[];
  signal?: AbortSignal;
  /** OpenAI-format tool schemas; omitted → no tools sent. */
  tools?: unknown[];
  /** Optional completion cap (tokens). */
  maxTokens?: number;
}

interface SseToolCallDelta {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

/**
 * Stream a chat completion. Emits text deltas; accumulates streamed
 * tool-call fragments and reports them complete on the `done` event.
 */
export async function* chatStream(req: ChatRequest): AsyncGenerator<ChatEvent> {
  const { provider, model, messages, signal } = req;
  let res: Response;
  try {
    res = await fetch(`${trimBase(provider.baseUrl)}/chat/completions`, {
      method: 'POST',
      headers: authHeaders(provider),
      signal,
      body: JSON.stringify({
        model,
        messages,
        stream: true,
        ...(req.tools ? { tools: req.tools } : {}),
        ...(req.maxTokens ? { max_tokens: req.maxTokens } : {}),
      }),
    });
  } catch (err) {
    yield { type: 'error', message: `Network error: ${(err as Error).message}` };
    return;
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    yield {
      type: 'error',
      message: `HTTP ${res.status}: ${truncate(text, 500) || res.statusText}`,
    };
    return;
  }

  const toolCalls = new Map<number, ToolCall>();
  let finishReason: string | undefined;

  try {
    for await (const data of parseSse(res)) {
      if (data === '[DONE]') break;
      let chunk: {
        choices?: Array<{
          delta?: {
            content?: string | null;
            tool_calls?: SseToolCallDelta[];
          };
          finish_reason?: string | null;
        }>;
      };
      try {
        chunk = JSON.parse(data);
      } catch {
        continue; // skip malformed/keep-alive payloads
      }
      const choice = chunk.choices?.[0];
      if (!choice) continue;
      if (choice.finish_reason) finishReason = choice.finish_reason;

      const delta = choice.delta;
      if (delta?.content) {
        yield { type: 'delta', text: delta.content };
      }
      for (const tc of delta?.tool_calls ?? []) {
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
    if ((err as Error).name === 'AbortError') {
      yield { type: 'done', finishReason: 'aborted' };
      return;
    }
    yield { type: 'error', message: `Stream error: ${(err as Error).message}` };
    return;
  }

  const calls = [...toolCalls.values()].filter((c) => c.function.name);
  yield { type: 'done', finishReason, toolCalls: calls.length > 0 ? calls : undefined };
}

function truncate(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, n) + '…';
}