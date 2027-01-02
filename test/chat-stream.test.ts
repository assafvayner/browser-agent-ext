import { describe, expect, it } from 'vitest';
import { chatStream } from '@/lib/providers';
import { DEFAULT_SETTINGS, type ChatEvent, type ProviderConfig } from '@/shared/types';

// Round-5 H2: chatStream is the most load-bearing function in the repo (the
// agent loop, the panel and the e2e all ride on it) yet had zero coverage.
// These stub global fetch with real SSE bodies and assert the contract.

const PROVIDER: ProviderConfig = {
  id: 'mock',
  kind: 'openai-compat',
  name: 'Mock',
  baseUrl: 'http://mock.local/v1',
  enabled: true,
};

function sseResponse(chunks: string[], status = 200): Response {
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(c));
      controller.close();
    },
  });
  return new Response(stream, { status });
}

function chunk(delta: Record<string, unknown>, finish: string | null = null): string {
  return `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`;
}

async function drain(gen: AsyncGenerator<ChatEvent>): Promise<ChatEvent[]> {
  const out: ChatEvent[] = [];
  for await (const ev of gen) out.push(ev);
  return out;
}

describe('chatStream (SSE contract)', () => {
  it('yields text deltas in order, then done with the finish reason', async () => {
    globalThis.fetch = async () =>
      sseResponse([
        chunk({ content: 'He' }),
        chunk({ content: 'llo' }),
        chunk({}, 'stop'),
        'data: [DONE]\n\n',
      ]);
    const evs = await drain(
      chatStream({ provider: PROVIDER, model: 'm', messages: [] }),
    );
    expect(evs.filter((e) => e.type === 'delta').map((e) => (e as { text: string }).text)).toEqual([
      'He', 'llo',
    ]);
    const done = evs.find((e) => e.type === 'done') as Extract<ChatEvent, { type: 'done' }>;
    expect(done.finishReason).toBe('stop');
  });

  it('accumulates streamed tool-call fragments by index into complete calls', async () => {
    globalThis.fetch = async () =>
      sseResponse([
        chunk({ tool_calls: [{ index: 0, id: 'call_1', function: { name: 'get', arguments: '{"ur' } }] }),
        chunk({ tool_calls: [{ index: 0, function: { name: '_text', arguments: 'l\":\"x\"}' } }] }),
        chunk({ tool_calls: [{ index: 1, id: 'call_2', function: { name: 'get_text', arguments: '{}' } }] }),
        chunk({}, 'tool_calls'),
        'data: [DONE]\n\n',
      ]);
    const evs = await drain(
      chatStream({ provider: PROVIDER, model: 'm', messages: [] }),
    );
    const done = evs.find((e) => e.type === 'done') as Extract<ChatEvent, { type: 'done' }>;
    expect(done.finishReason).toBe('tool_calls');
    expect(done.toolCalls).toHaveLength(2);
    expect(done.toolCalls![0]!.function).toEqual({ name: 'get_text', arguments: '{"url":"x"}' });
    expect(done.toolCalls![0]!.id).toBe('call_1');
    expect(done.toolCalls![1]!.function.name).toBe('get_text');
  });

  it('drops tool-call fragments that never received a name', async () => {
    globalThis.fetch = async () =>
      sseResponse([
        chunk({ tool_calls: [{ index: 0, id: 'orphan', function: { arguments: '{"a":1}' } }] }),
        chunk({}, 'stop'),
        'data: [DONE]\n\n',
      ]);
    const evs = await drain(chatStream({ provider: PROVIDER, model: 'm', messages: [] }));
    const done = evs.find((e) => e.type === 'done') as Extract<ChatEvent, { type: 'done' }>;
    expect(done.toolCalls).toBeUndefined();
  });

  it('skips malformed payloads instead of dying', async () => {
    globalThis.fetch = async () =>
      sseResponse([
        'data: {not-json\n\n',
        chunk({ content: 'ok' }),
        chunk({}, 'stop'),
        'data: [DONE]\n\n',
      ]);
    const evs = await drain(chatStream({ provider: PROVIDER, model: 'm', messages: [] }));
    expect(evs.some((e) => e.type === 'delta')).toBe(true);
    expect(evs.some((e) => e.type === 'error')).toBe(false);
  });

  it('surfaces non-OK HTTP as an error event', async () => {
    globalThis.fetch = async () => sseResponse(['nope'], 500);
    const evs = await drain(chatStream({ provider: PROVIDER, model: 'm', messages: [] }));
    const err = evs.find((e) => e.type === 'error') as Extract<ChatEvent, { type: 'error' }>;
    expect(err.message).toContain('HTTP 500');
  });

  it('maps an aborted signal to done/aborted, not an error (round-5 M5)', async () => {
    const controller = new AbortController();
    globalThis.fetch = async () => {
      controller.abort();
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    };
    const evs = await drain(
      chatStream({ provider: PROVIDER, model: 'm', messages: [], signal: controller.signal }),
    );
    expect(evs.some((e) => e.type === 'error')).toBe(false);
    const done = evs.find((e) => e.type === 'done') as Extract<ChatEvent, { type: 'done' }>;
    expect(done.finishReason).toBe('aborted');
  });

  it('sends the OpenAI-shaped body the endpoints expect', async () => {
    let seen: Record<string, unknown> = {};
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      seen = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return sseResponse([chunk({ content: 'x' }), chunk({}, 'stop'), 'data: [DONE]\n\n']);
    }) as typeof fetch;
    await drain(
      chatStream({
        provider: { ...PROVIDER, apiKey: 'k' },
        model: 'mock-model',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ type: 'function', function: { name: 't', parameters: {} } }],
      }),
    );
    expect(seen.model).toBe('mock-model');
    expect(seen.stream).toBe(true);
    expect(Array.isArray(seen.tools)).toBe(true);
  });
});