import {
  DEFAULT_SETTINGS,
  type AppSettings,
  type LocalModelSettings,
  type ProviderConfig,
} from '@/shared/types';
import { isTheme } from './theme';
import { LOCAL_PROVIDER_ID } from './local-model';

const SETTINGS_KEY = 'settings';

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Deep-copy settings into a plain, storage-safe object.
 *
 * Deliberately JSON-based, NOT structuredClone: callers pass live Svelte 5
 * `$state` proxies, and structuredClone on those has been observed to throw
 * "#<Object> could not be cloned" (the OAuth-flow save failure). Settings is
 * entirely JSON-safe data, so a round-trip is equivalent here.
 */
function snapshot<T>(obj: T): T {
  return JSON.parse(JSON.stringify(obj)) as T;
}

/**
 * Load settings, defensively. Storage may contain values written by older
 * (buggier) versions or corrupted shapes; we validate field-by-field and
 * fall back to defaults for anything invalid instead of throwing — a hung
 * "Loading…" page is worse than resetting one field. Invalid shapes are
 * console.warned with a raw snippet for diagnosis.
 */
export async function loadSettings(): Promise<AppSettings> {
  const stored = await chrome.storage.local.get(SETTINGS_KEY);
  const raw: unknown = stored[SETTINGS_KEY];

  if (raw === undefined || raw === null) {
    return snapshot(DEFAULT_SETTINGS);
  }
  if (!isPlainObject(raw)) {
    console.warn(
      '[browser-agent-ext] stored settings is not an object; using defaults. Raw:',
      snippet(raw),
    );
    return snapshot(DEFAULT_SETTINGS);
  }

  const providers = sanitizeProviders(raw.providers);
  const lastUsedModel = isPlainObject(raw.lastUsedModel)
    ? (raw.lastUsedModel as Record<string, string>)
    : {};
  const targetTabIds = Array.isArray(raw.targetTabIds)
    ? (raw.targetTabIds as unknown[]).filter((t): t is number => typeof t === 'number')
    : [];

  return {
    providers,
    // Round-7 hunt (data F3 / ui F4): an id that matches no provider (and
    // isn't the virtual local one) leaves the panel with a blank selector
    // and no recovery path; fall back to undefined so boot logic defaults.
    activeProviderId:
      typeof raw.activeProviderId === 'string' &&
      (raw.activeProviderId === LOCAL_PROVIDER_ID ||
        providers.some((p) => p.id === raw.activeProviderId))
        ? raw.activeProviderId
        : undefined,
    lastUsedModel,
    targetTabIds,
    // Strict boolean: a corrupt truthy string must NOT silently enable danger
    // mode (fail-closed on a safety flag).
    dangerMode: raw.dangerMode === true,
    maxSteps: typeof raw.maxSteps === 'number' && raw.maxSteps > 0 ? raw.maxSteps : 50,
    theme: isTheme(raw.theme) ? raw.theme : 'system',
    localModel: sanitizeLocalModel(raw.localModel),
  };
}

function sanitizeLocalModel(value: unknown): LocalModelSettings {
  const def = DEFAULT_SETTINGS.localModel;
  if (!isPlainObject(value)) return { ...def };
  const raw = value as Record<string, unknown>;
  return {
    enabled: raw.enabled === true,
    url: typeof raw.url === 'string' && raw.url.length > 0 ? raw.url : def.url,
    // Missing/false-like → default on: WebGPU is the faster path whenever the
    // browser has it, and CPU remains the automatic fallback.
    webgpu: raw.webgpu !== false,
  };
}

function sanitizeProviders(value: unknown): ProviderConfig[] {
  if (!Array.isArray(value)) {
    if (value !== undefined) {
      console.warn(
        '[browser-agent-ext] stored settings.providers is not an array; using default providers. Raw:',
        snippet(value),
      );
    }
    return snapshot(DEFAULT_SETTINGS.providers);
  }
  // Round-5 M2: id alone is not enough — a stored provider with a garbage
  // kind or a non-string baseUrl poisons listModels/authHeaders downstream.
  const KINDS = new Set(['huggingface', 'openrouter', 'openai-compat']);
  const valid = value.filter((p): p is ProviderConfig => {
    if (!isPlainObject(p)) return false;
    const r = p as Record<string, unknown>;
    return (
      typeof r.id === 'string' &&
      typeof r.baseUrl === 'string' &&
      KINDS.has(String(r.kind))
    );
  });
  // Never return an empty provider list if we had defaults to fall back on.
  if (valid.length === 0) return snapshot(DEFAULT_SETTINGS.providers);
  return valid.map((p) => ({ ...p, enabled: p.enabled !== false }));
}

function snippet(v: unknown): string {
  try {
    const s = JSON.stringify(v) ?? String(v);
    return s.length > 300 ? s.slice(0, 300) + '…' : s;
  } catch {
    return String(v);
  }
}

export async function saveSettings(settings: AppSettings): Promise<void> {
  // Snapshot before storing: the caller's object may be a Svelte $state proxy
  // (see snapshot() — structuredClone is not safe on those).
  await chrome.storage.local.set({ [SETTINGS_KEY]: snapshot(settings) });
}

export function getProvider(settings: AppSettings, id: string): ProviderConfig | undefined {
  return settings.providers.find((p) => p.id === id);
}

/**
 * Whether a provider's endpoint will reject unauthenticated requests.
 *
 * HF router and OpenRouter always require a credential. OpenAI-compatible
 * servers (llama.cpp, Ollama, vLLM, LM Studio) commonly run without auth,
 * so a key there is optional; if a remote one does demand auth, the failing
 * /models call surfaces as an error in the UI rather than a silent block.
 */
export function providerRequiresCredential(provider: ProviderConfig): boolean {
  return provider.kind === 'huggingface' || provider.kind === 'openrouter';
}

/** Effective credential for a provider: OAuth token if fresher, else pasted key. */
export function getCredential(provider: ProviderConfig): string | undefined {
  if (provider.kind === 'huggingface' && provider.oauth?.accessToken) {
    const expired = provider.oauth.expiresAt !== undefined && provider.oauth.expiresAt < Date.now();
    if (!expired) return provider.oauth.accessToken;
  }
  return provider.apiKey || undefined;
}