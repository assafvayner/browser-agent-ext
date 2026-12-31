import type { ChatEvent, ChatMessage, ModelInfo, ProviderConfig } from '@/shared/types';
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
    headers['HTTP-Referer'] = 'https://github.com/browser-agent-ext';
    headers['X-Title'] = 'Browser Agent Ext';
  }
  return headers;
}

function trimBase(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '');
}

/** List models from a /models endpoint. Falls back to provider.models if set. */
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
  const body = (await res.json()) as {
    data?: Array<{
      id?: string;
      name?: string;
      canonical_slug?: string;
      context_length?: number;
      supported_parameters?: string[];
    }>;
  };
  const models = (body.data ?? [])
    .map((m) => {
      const id = m.id ?? m.canonical_slug ?? m.name;
      if (!id) return null;
      const params = m.supported_parameters ?? [];
      const info: ModelInfo = {
        id,
        tools:
          params.includes('tools') || params.includes('tool_choice') ? true : undefined,
        // modality flags vary per provider; refine per-adapter later
        contextLength: m.context_length,
      };
      return info;
    })
    .filter((m): m is ModelInfo => m !== null);
  return models;
}

/**
 * Default-model rule (D18): last-used model if still in the catalog,
 * otherwise the most popular / first tool-capable chat model, deterministic.
 */
export function pickDefaultModel(models: ModelInfo[], lastUsed?: string): string | undefined {
  if (models.length === 0) return undefined;
  if (lastUsed && models.some((m) => m.id === lastUsed)) return lastUsed;
  const toolCapable = models.filter((m) => m.tools !== false);
  const pool = toolCapable.length > 0 ? toolCapable : models;
  // No reliable popularity signal in the OpenAI-compat catalog; use catalog order
  // (HF router returns its preferred ordering). First entry = our "most popular" proxy.
  return pool[0]?.id;
}

export interface ChatRequest {
  provider: ProviderConfig;
  model: string;
  messages: ChatMessage[];
  signal?: AbortSignal;
  /** Reserved for M1+; unused in M0. */
  tools?: unknown[];
}

interface SseToolCallDelta {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

/**
 * Stream a chat completion. Emits deltas; accumulates streamed tool-call
 * fragments and emits them as complete events at the end.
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

  // tool-call accumulation across streamed fragments
  const toolCalls = new Map<number, { id: string; name: string; arguments: string }>();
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
        const cur = toolCalls.get(idx) ?? { id: '', name: '', arguments: '' };
        if (tc.id) cur.id = tc.id;
        if (tc.function?.name) cur.name += tc.function.name;
        if (tc.function?.arguments) cur.arguments += tc.function.arguments;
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

  for (const tc of toolCalls.values()) {
    if (tc.name) {
      yield { type: 'tool_call', id: tc.id, name: tc.name, arguments: tc.arguments };
    }
  }
  yield { type: 'done', finishReason };
}

function truncate(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, n) + '…';
}