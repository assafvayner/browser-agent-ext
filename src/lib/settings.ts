import { DEFAULT_SETTINGS, type AppSettings, type ProviderConfig } from '@/shared/types';

const SETTINGS_KEY = 'settings';

export async function loadSettings(): Promise<AppSettings> {
  const stored = await chrome.storage.local.get(SETTINGS_KEY);
  const raw = stored[SETTINGS_KEY] as AppSettings | undefined;
  if (!raw) return structuredClone(DEFAULT_SETTINGS);
  // Merge over defaults so new fields get sane values on upgrade.
  return {
    ...structuredClone(DEFAULT_SETTINGS),
    ...raw,
    providers: (raw.providers ?? []).map((p) => ({ ...p })),
    lastUsedModel: raw.lastUsedModel ?? {},
  };
}

export async function saveSettings(settings: AppSettings): Promise<void> {
  await chrome.storage.local.set({ [SETTINGS_KEY]: settings });
}

export function getProvider(settings: AppSettings, id: string): ProviderConfig | undefined {
  return settings.providers.find((p) => p.id === id);
}

/** Effective credential for a provider: OAuth token if fresher, else pasted key. */
export function getCredential(provider: ProviderConfig): string | undefined {
  if (provider.kind === 'huggingface' && provider.oauth?.accessToken) {
    const expired = provider.oauth.expiresAt !== undefined && provider.oauth.expiresAt < Date.now();
    if (!expired) return provider.oauth.accessToken;
  }
  return provider.apiKey || undefined;
}