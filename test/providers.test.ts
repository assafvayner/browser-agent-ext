import { afterEach, describe, expect, it, vi } from 'vitest';
import { listModels, pickDefaultModel } from '@/lib/providers';
import type { ModelInfo, ProviderConfig } from '@/shared/types';

const hf: ProviderConfig = {
  id: 'huggingface',
  kind: 'huggingface',
  name: 'Hugging Face',
  baseUrl: 'https://router.huggingface.co/v1',
  apiKey: 'test-token',
  enabled: true,
};

function stubModels(data: unknown) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify({ data }), { status: 200 })),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('listModels: HF router schema (per-provider supports_tools)', () => {
  it('parses tool capability from live providers and vision from input_modalities', async () => {
    stubModels([
      {
        id: 'Amazon-FMR/Ergo',
        architecture: { input_modalities: ['text'] },
        providers: [
          { provider: 'amazon-bedrock', status: 'live', supports_tools: true, context_length: 1048568 },
          { provider: 'deadco', status: 'delisted', supports_tools: false },
        ],
      },
      {
        id: 'Qwen/Qwen4-35B-A3B',
        architecture: { input_modalities: ['text', 'image'] },
        providers: [{ provider: 'someco', status: 'live', supports_tools: true, context_length: 1000000 }],
      },
    ]);
    const models = await listModels(hf);
    expect(models).toHaveLength(2);
    expect(models[0]).toMatchObject({ id: 'Amazon-FMR/Ergo', tools: true, vision: undefined, contextLength: 1048568 });
    expect(models[1]).toMatchObject({ id: 'Qwen/Qwen4-35B-A3B', tools: true, vision: true });
  });

  it('treats a model with no tool-capable live provider as tools: undefined', async () => {
    stubModels([
      { id: 'x/y', providers: [{ provider: 'a', status: 'live', supports_tools: false }] },
    ]);
    const models = await listModels(hf);
    expect(models[0]!.tools).toBeUndefined();
  });
});

describe('listModels: OpenAI/OpenRouter schema (supported_parameters)', () => {
  const or: ProviderConfig = { ...hf, id: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1' };

  it('parses tools from supported_parameters and context_length', async () => {
    stubModels([
      { id: 'meta-llama/x', supported_parameters: ['tools', 'tool_choice', 'temperature'], context_length: 128000 },
      { id: 'plain/y', supported_parameters: ['temperature'] },
    ]);
    const models = await listModels(or);
    expect(models[0]).toMatchObject({ id: 'meta-llama/x', tools: true, contextLength: 128000 });
    expect(models[1]!.tools).toBeUndefined();
  });
});

describe('listModels: edge cases', () => {
  it('uses provider.models verbatim when configured (no fetch)', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const models = await listModels({ ...hf, models: ['a', 'b'] });
    expect(models).toEqual([{ id: 'a' }, { id: 'b' }]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('falls back through id → canonical_slug → name and skips id-less entries', async () => {
    stubModels([
      { canonical_slug: 'slug/one' },
      { name: 'Named Model' },
      { supported_parameters: [] }, // no id at all → skipped
    ]);
    const models = await listModels(hf);
    expect(models.map((m) => m.id)).toEqual(['slug/one', 'Named Model']);
  });

  it('handles a body without a data array', async () => {
    stubModels(undefined);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
    expect(await listModels(hf)).toEqual([]);
  });

  it('throws on non-OK responses', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 401 })));
    await expect(listModels(hf)).rejects.toThrow(/401/);
  });
});

describe('pickDefaultModel (D18 rule)', () => {
  const models: ModelInfo[] = [
    { id: 'first', tools: true },
    { id: 'second', tools: true },
    { id: 'no-tools', tools: false },
  ];

  it('returns the last-used model when still available', () => {
    expect(pickDefaultModel(models, 'second')).toBe('second');
  });

  it('falls back to the first tool-capable model when last-used is gone', () => {
    expect(pickDefaultModel(models, 'retired-model')).toBe('first');
  });

  it('skips non-tool-capable models in the fallback pool', () => {
    expect(pickDefaultModel([{ id: 'no-tools', tools: false }, { id: 'good', tools: true }], 'gone')).toBe('good');
  });

  it('uses catalog order when nothing is tool-capable', () => {
    // Note: tools: undefined means "unknown capability" and stays in the pool;
    // only explicit tools: false is excluded.
    expect(pickDefaultModel([{ id: 'a', tools: false }, { id: 'b', tools: false }], 'gone')).toBe('a');
  });

  it('returns undefined for an empty catalog', () => {
    expect(pickDefaultModel([], 'anything')).toBeUndefined();
  });
});