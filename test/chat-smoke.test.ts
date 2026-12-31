/**
 * Live smoke test against the HF router. Skipped unless HF_TOKEN is set
 * (it IS skipped by default — a bare `pnpm test` makes no network calls).
 * Deliberately tiny: one request, small max_tokens, trivial tool.
 * Run: HF_TOKEN=... HF_MODEL=... pnpm vitest run test/chat-smoke.test.ts
 */
import { describe, expect, it } from 'vitest';
import { chatStream } from '../src/lib/providers';
import type { ProviderConfig } from '../src/shared/types';

const token = process.env.HF_TOKEN;
// Model id is env-overridable; default matches the live router catalog id.
// (D18: model names shouldn't be hardcoded — this is a test default only.)
const model = process.env.HF_MODEL ?? 'Amazon-FMR/Ergo';
const provider: ProviderConfig = {
  id: 'huggingface',
  kind: 'huggingface',
  name: 'Hugging Face',
  baseUrl: 'https://router.huggingface.co/v1',
  apiKey: token,
  enabled: true,
};

describe('chatStream (live)', () => {
  it.skipIf(!token)(
    'streams a tool call for a trivial tool',
    async () => {
      const tool = {
        type: 'function',
        function: {
          name: 'get_current_time',
          description: 'Get the current time in a city.',
          parameters: {
            type: 'object',
            properties: { city: { type: 'string' } },
            required: ['city'],
          },
        },
      };
      let text = '';
      let toolCalls: { id: string; name: string; args: string }[] = [];
      let error: string | undefined;

      for await (const ev of chatStream({
        provider,
        model,
        messages: [
          { role: 'user', content: 'What time is it in Tel Aviv? Use the tool.' },
        ],
        tools: [tool],
        maxTokens: 400,
        signal: AbortSignal.timeout(90_000),
      })) {
        if (ev.type === 'delta') text += ev.text;
        if (ev.type === 'done' && ev.toolCalls) {
          toolCalls = ev.toolCalls.map((c) => ({ id: c.id, name: c.function.name, args: c.function.arguments }));
        }
        if (ev.type === 'error') error = ev.message;
      }

      expect(error, error).toBeUndefined();
      expect(toolCalls.length, `expected a tool call, got text: ${text.slice(0, 200)}`).toBeGreaterThan(0);
      expect(toolCalls[0]!.name).toBe('get_current_time');
    },
    120_000,
  );
});