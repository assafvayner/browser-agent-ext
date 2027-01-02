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
    /** For future auto-refresh (refresh tokens live 3 months of inactivity). */
    refreshToken?: string;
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
  /** Tab ids the agent is allowed to act on (D5). Persisted best-effort. */
  targetTabIds: number[];
  /** "Dangerously skip permissions" (D6): bypass confirmations only. */
  dangerMode: boolean;
  /** Max agent steps per run. */
  maxSteps: number;
  /** UI theme: follow OS or force light/dark. */
  theme: 'system' | 'light' | 'dark';
  /** In-browser inference via @wllama/wllama (M6/D19): GGUF runs in the side panel. */
  localModel: LocalModelSettings;
}

export interface LocalModelSettings {
  /** Off by default: downloading a multi-GB model is never a silent choice. */
  enabled: boolean;
  /** Direct GGUF URL (HF resolve link, local server, anything fetchable). */
  url: string;
  /**
   * WebGPU offload (wllama auto-enables it when the browser has it; false
   * forces CPU-only via n_gpu_layers=0). Performance hint only — the model
   * loads either way.
   */
  webgpu: boolean;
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
  targetTabIds: [],
  dangerMode: false,
  maxSteps: 50,
  theme: 'system',
  localModel: {
    enabled: false,
    url: 'https://huggingface.co/unsloth/Qwen3-4B-Instruct-2507-GGUF/resolve/main/Qwen3-4B-Instruct-2507-Q4_K_M.gguf',
    webgpu: true,
  },
};

/** A tool call as streamed/returned by an OpenAI-compatible model. */
export interface ToolCall {
  id: string;
  type?: 'function';
  function: { name: string; arguments: string };
}

/** Chat message (OpenAI-compatible shape, superset of what the UI displays). */
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  /** assistant messages that requested tool calls */
  tool_calls?: ToolCall[];
  /** tool result messages */
  tool_call_id?: string;
  name?: string;
}

/** Events emitted while streaming a chat completion. */
export type ChatEvent =
  | { type: 'delta'; text: string }
  | { type: 'done'; finishReason?: string; toolCalls?: ToolCall[] }
  | { type: 'error'; message: string };

export interface ModelInfo {
  id: string;
  /** Tool calling supported by at least one live provider. */
  tools?: boolean;
  /** Accepts image input. */
  vision?: boolean;
  contextLength?: number;
}