/** Provider configuration. Persisted in chrome.storage.local. */
export interface ProviderConfig {
  /** Stable id: 'huggingface' | 'openrouter' | 'custom-<n>' */
  id: string;
  kind: 'huggingface' | 'openrouter' | 'openai-compat';
  name: string;
  /** OpenAI-compatible base URL, e.g. https://router.huggingface.co/v1 */
  baseUrl: string;
  /** Pasted API key / token (escape hatch, and how OpenRouter/custom work today). */
  apiKey?: string;
  /** How the huggingface credential was obtained. */
  authMode?: 'pasted' | 'oauth';
  /** OAuth-derived token (huggingface only). */
  oauth?: {
    accessToken: string;
    /** epoch ms; undefined = unknown/no expiry */
    expiresAt?: number;
    scope?: string;
  };
  /** Manually-listed model ids (openai-compat without a catalog endpoint). */
  models?: string[];
  enabled: boolean;
}

export interface AppSettings {
  providers: ProviderConfig[];
  activeProviderId?: string;
  /** providerId -> last used model id (drives the default-model rule, D18). */
  lastUsedModel: Record<string, string>;
}

export const DEFAULT_SETTINGS: AppSettings = {
  providers: [
    {
      id: 'huggingface',
      kind: 'huggingface',
      name: 'Hugging Face',
      baseUrl: 'https://router.huggingface.co/v1',
      enabled: true,
    },
    {
      id: 'openrouter',
      kind: 'openrouter',
      name: 'OpenRouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      enabled: true,
    },
  ],
  lastUsedModel: {},
};

/** Chat message shape (OpenAI-compatible subset we use in M0). */
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/** Events emitted while streaming a chat completion. */
export type ChatEvent =
  | { type: 'delta'; text: string }
  | { type: 'tool_call'; id: string; name: string; arguments: string }
  | { type: 'done'; finishReason?: string }
  | { type: 'error'; message: string };

export interface ModelInfo {
  id: string;
  /** Provider-reported capability flags where available. */
  tools?: boolean;
  vision?: boolean;
  contextLength?: number;
}