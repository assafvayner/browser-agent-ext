import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadSettings, saveSettings, getCredential, providerRequiresCredential } from '@/lib/settings';
import { LOCAL_PROVIDER_ID } from '@/lib/local-model';
import { DEFAULT_SETTINGS, type AppSettings } from '@/shared/types';

// Minimal chrome.storage.local stub.
let store: Record<string, unknown> = {};
beforeEach(() => {
  store = {};
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: async (key: string) => (key in store ? { [key]: store[key] } : {}),
        set: async (obj: Record<string, unknown>) => Object.assign(store, obj),
      },
    },
  });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('loadSettings: self-healing (corrupt storage must never throw)', () => {
  it('returns defaults when storage is empty', async () => {
    expect(await loadSettings()).toEqual(DEFAULT_SETTINGS);
  });

  it('returns defaults when the stored value is not an object', async () => {
    store = { settings: 'garbage' };
    expect(await loadSettings()).toEqual(DEFAULT_SETTINGS);
    expect(console.warn).toHaveBeenCalled();
  });

  it('replaces a non-array providers with defaults (the real-world corruption)', async () => {
    store = { settings: { providers: { 0: { id: 'x' } }, lastUsedModel: {} } };
    const s = await loadSettings();
    expect(s.providers).toEqual(DEFAULT_SETTINGS.providers);
    expect(console.warn).toHaveBeenCalled();
  });

  it('drops invalid provider entries but keeps valid ones', async () => {
    const good = DEFAULT_SETTINGS.providers[0]!;
    store = {
      settings: {
        providers: [good, null, 42, { name: 'no-id' }, { id: 'custom-1', kind: 'openai-compat', name: 'C', baseUrl: 'http://x/v1', enabled: true }],
      },
    };
    const s = await loadSettings();
    expect(s.providers.map((p) => p.id)).toEqual([good.id, 'custom-1']);
  });

  it('drops providers with invalid kind or baseUrl (round-5 M2)', async () => {
    store = {
      settings: {
        providers: [
          { id: 'bad-kind', kind: 'nonsense', name: 'K', baseUrl: 'http://x/v1', enabled: true },
          { id: 'bad-url', kind: 'openai-compat', name: 'U', baseUrl: 42, enabled: true },
          { id: 'ok', kind: 'openai-compat', name: 'O', baseUrl: 'http://x/v1', enabled: true },
        ],
      },
    };
    const s = await loadSettings();
    expect(s.providers.map((p) => p.id)).toEqual(['ok']);
  });

  it('drops a dangling activeProviderId (round-7 data F3)', async () => {
    store = { settings: { providers: DEFAULT_SETTINGS.providers, activeProviderId: 'ghost' } };
    let s = await loadSettings();
    expect(s.activeProviderId).toBeUndefined();

    // The virtual local provider id is valid even though it is not in the
    // providers list.
    store = {
      settings: { providers: DEFAULT_SETTINGS.providers, activeProviderId: LOCAL_PROVIDER_ID },
    };
    s = await loadSettings();
    expect(s.activeProviderId).toBe(LOCAL_PROVIDER_ID);

    store = {
      settings: {
        providers: DEFAULT_SETTINGS.providers,
        activeProviderId: DEFAULT_SETTINGS.providers[0]!.id,
      },
    };
    s = await loadSettings();
    expect(s.activeProviderId).toBe(DEFAULT_SETTINGS.providers[0]!.id);
  });

  it('localModel sanitization is fail-closed on enabled and url (round-5 M3)', async () => {
    // A hand-edited string "yes"/"false" must never arm a multi-GB download.
    store = { settings: { localModel: { enabled: 'yes', url: 42 } } };
    let s = await loadSettings();
    expect(s.localModel).toEqual({
      enabled: false,
      url: DEFAULT_SETTINGS.localModel.url,
      webgpu: DEFAULT_SETTINGS.localModel.webgpu,
    });

    store = { settings: { localModel: 'garbage' } };
    s = await loadSettings();
    expect(s.localModel.enabled).toBe(false);

    store = { settings: { localModel: { enabled: true, url: '' } } };
    s = await loadSettings();
    expect(s.localModel).toEqual({ enabled: true, url: DEFAULT_SETTINGS.localModel.url, webgpu: true });

    store = { settings: { localModel: { enabled: true, url: 'http://x/m.gguf' } } };
    s = await loadSettings();
    expect(s.localModel).toEqual({ enabled: true, url: 'http://x/m.gguf', webgpu: true });

    // webgpu missing → on; explicit false → CPU-only.
    store = { settings: { localModel: { enabled: true, url: 'http://x/m.gguf', webgpu: false } } };
    s = await loadSettings();
    expect(s.localModel.webgpu).toBe(false);
  });

  it('falls back to defaults when every provider entry is invalid', async () => {
    store = { settings: { providers: [null, 'x'] } };
    expect((await loadSettings()).providers).toEqual(DEFAULT_SETTINGS.providers);
  });

  it('sanitizes lastUsedModel / targetTabIds / maxSteps / dangerMode', async () => {
    store = {
      settings: {
        providers: DEFAULT_SETTINGS.providers,
        lastUsedModel: 'not-an-object',
        targetTabIds: [1, 'two', null, 3],
        maxSteps: -5,
        dangerMode: 'yes-please',
      },
    };
    const s = await loadSettings();
    expect(s.lastUsedModel).toEqual({});
    expect(s.targetTabIds).toEqual([1, 3]);
    expect(s.maxSteps).toBe(50);
    expect(s.dangerMode).toBe(false); // corrupt truthy string must NOT enable danger mode (fail-closed)
  });

  it('preserves dangerMode only when it is an actual boolean true', async () => {
    store = { settings: { providers: DEFAULT_SETTINGS.providers, dangerMode: true } };
    expect((await loadSettings()).dangerMode).toBe(true);
    store = { settings: { providers: DEFAULT_SETTINGS.providers, dangerMode: 'true' } };
    expect((await loadSettings()).dangerMode).toBe(false);
  });

  it('round-trips a valid settings object', async () => {
    const s: AppSettings = {
      ...structuredClone(DEFAULT_SETTINGS),
      activeProviderId: 'openrouter',
      targetTabIds: [11, 12],
      lastUsedModel: { huggingface: 'Amazon-FMR/Ergo' },
    };
    await saveSettings(s);
    expect(await loadSettings()).toEqual(s);
  });
});

describe('saveSettings', () => {
  it('stores a snapshot: later mutation of the source object does not affect storage', async () => {
    const s = structuredClone(DEFAULT_SETTINGS);
    await saveSettings(s);
    s.targetTabIds.push(99);
    s.providers[0]!.name = 'mutated';
    const stored = store['settings'] as AppSettings;
    expect(stored.targetTabIds).toEqual([]);
    expect(stored.providers[0]!.name).toBe(DEFAULT_SETTINGS.providers[0]!.name);
  });
});

describe('getCredential', () => {
  it('prefers a fresh OAuth token over a pasted key', () => {
    const p = { ...DEFAULT_SETTINGS.providers[0]!, apiKey: 'hf_pasted', oauth: { accessToken: 'hf_oauth', expiresAt: Date.now() + 60_000 } };
    expect(getCredential(p)).toBe('hf_oauth');
  });

  it('falls back to the pasted key when the OAuth token is expired', () => {
    const p = { ...DEFAULT_SETTINGS.providers[0]!, apiKey: 'hf_pasted', oauth: { accessToken: 'hf_oauth', expiresAt: Date.now() - 1000 } };
    expect(getCredential(p)).toBe('hf_pasted');
  });

  it('returns undefined when there is no credential', () => {
    expect(getCredential(DEFAULT_SETTINGS.providers[0]!)).toBeUndefined();
  });
});
describe('providerRequiresCredential', () => {
  it('is true for providers that mandate auth', () => {
    expect(
      providerRequiresCredential({
        id: 'hf',
        kind: 'huggingface',
        name: 'HF',
        baseUrl: 'https://router.huggingface.co/v1',
        enabled: true,
      }),
    ).toBe(true);
    expect(
      providerRequiresCredential({
        id: 'or',
        kind: 'openrouter',
        name: 'OR',
        baseUrl: 'https://openrouter.ai/api/v1',
        enabled: true,
      }),
    ).toBe(true);
  });

  it('is false for openai-compat endpoints (keyless local servers)', () => {
    expect(
      providerRequiresCredential({
        id: 'local',
        kind: 'openai-compat',
        name: 'Local',
        baseUrl: 'http://127.0.0.1:8080/v1',
        enabled: true,
      }),
    ).toBe(false);
  });
});
