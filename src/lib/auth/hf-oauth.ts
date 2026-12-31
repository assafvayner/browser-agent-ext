/**
 * "Sign in with Hugging Face" — OAuth 2.0 device-code flow (public client, no secret).
 *
 * HF's authorization server supports public clients with PKCE and device code,
 * so the extension can obtain an inference token without any backend or redirect
 * URI registration (DESIGN §3, decision D14).
 *
 * Endpoints VERIFIED against the live server (Dec 2026):
 *   - device code: POST https://huggingface.co/oauth/device
 *   - token:       POST https://huggingface.co/oauth/token
 *     (grant_type=urn:ietf:params:oauth:grant-type:device_code)
 * Scopes: `inference-api` = "Make inference requests to Inference Providers on
 * behalf of the user" (per https://huggingface.co/docs/hub/oauth).
 * Access tokens expire after 8h by default; refresh tokens (returned by the
 * device flow) live 3 months of inactivity — auto-refresh is a TODO, users can
 * re-sign-in meanwhile.
 */

const HF_OAUTH_BASE = 'https://huggingface.co/oauth';

/** Scopes: identity + Inference Providers access. */
export const HF_OAUTH_SCOPE = 'openid profile inference-api';

/**
 * Client id of the public OAuth app shipped with the build.
 * Register the app per docs/hf-oauth-setup.md and paste the id here (or set
 * it via WXT env: WXT_PUBLIC_HF_OAUTH_CLIENT_ID).
 */
export const HF_OAUTH_CLIENT_ID: string =
  (typeof import.meta !== 'undefined' &&
    (import.meta as Record<string, any>).env?.WXT_PUBLIC_HF_OAUTH_CLIENT_ID) ||
  '';

export interface DeviceCodeResponse {
  device_code: string;
  user_code: string;
  verification_uri: string;
  /**
   * RFC 8628 optional field: verification URI that already includes the user
   * code (e.g. ?user_code=…). HF does not return it today; when they do,
   * opening it directly skips the user typing the code. See
   * docs/hf-device-prefill-proposal.md.
   */
  verification_uri_complete?: string;
  /** seconds */
  interval?: number;
  expires_in?: number;
}

export interface HfTokenResult {
  accessToken: string;
  /** epoch ms */
  expiresAt?: number;
  scope?: string;
  refreshToken?: string;
}

async function formPost(url: string, params: Record<string, string>): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
  });
}

export async function startDeviceFlow(
  clientId: string = HF_OAUTH_CLIENT_ID,
  scope: string = HF_OAUTH_SCOPE,
): Promise<DeviceCodeResponse> {
  if (!clientId) {
    throw new Error(
      'No HF OAuth client id configured. See docs/hf-oauth-setup.md to register a public OAuth app, or paste an HF token in settings instead.',
    );
  }
  const res = await formPost(`${HF_OAUTH_BASE}/device`, {
    client_id: clientId,
    scope,
  });
  if (!res.ok) {
    throw new Error(`Device code request failed: ${res.status} ${await res.text()}`);
  }
  return (await res.json()) as DeviceCodeResponse;
}

export type PollResult =
  | { status: 'pending' }
  | { status: 'slow_down' }
  | { status: 'expired' }
  | { status: 'error'; message: string }
  | ({ status: 'ok' } & HfTokenResult);

/** One poll of the token endpoint. Caller drives the interval/backoff. */
export async function pollDeviceToken(
  deviceCode: string,
  clientId: string = HF_OAUTH_CLIENT_ID,
): Promise<PollResult> {
  const res = await formPost(`${HF_OAUTH_BASE}/token`, {
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    device_code: deviceCode,
    client_id: clientId,
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (res.ok && body.access_token) {
    return {
      status: 'ok',
      accessToken: body.access_token,
      expiresAt:
        typeof body.expires_in === 'number' ? Date.now() + body.expires_in * 1000 : undefined,
      scope: body.scope,
      refreshToken: body.refresh_token,
    };
  }
  switch (body.error) {
    case 'authorization_pending':
      return { status: 'pending' };
    case 'slow_down':
      return { status: 'slow_down' };
    case 'expired_token':
    case 'expired_login':
      return { status: 'expired' };
    default:
      return { status: 'error', message: body.error_description ?? body.error ?? `HTTP ${res.status}` };
  }
}

/**
 * Full device flow: show the user the code + URL, poll until done.
 * Calls onPrompt with the human-facing instructions (including an expiry
 * timestamp so the autofill content script knows when the code is stale).
 */
export async function runDeviceFlow(
  onPrompt: (info: {
    userCode: string;
    verificationUri: string;
    /** Present once HF returns verification_uri_complete; open this instead. */
    verificationUriComplete?: string;
    expiresAt: number;
  }) => void,
  clientId?: string,
  scope?: string,
  signal?: AbortSignal,
): Promise<HfTokenResult> {
  const start = await startDeviceFlow(clientId, scope);
  onPrompt({
    userCode: start.user_code,
    verificationUri: start.verification_uri,
    verificationUriComplete: start.verification_uri_complete || undefined,
    expiresAt: Date.now() + (start.expires_in ?? 300) * 1000,
  });

  let intervalMs = (start.interval ?? 5) * 1000;
  const deadline = Date.now() + (start.expires_in ?? 300) * 1000;

  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error('Sign-in cancelled');
    await sleep(intervalMs, signal);
    const result = await pollDeviceToken(start.device_code, clientId);
    switch (result.status) {
      case 'ok':
        return {
          accessToken: result.accessToken,
          expiresAt: result.expiresAt,
          scope: result.scope,
          refreshToken: result.refreshToken,
        };
      case 'pending':
        continue;
      case 'slow_down':
        intervalMs += 5000;
        continue;
      case 'expired':
        throw new Error('Sign-in expired — please try again.');
      case 'error':
        throw new Error(`Sign-in failed: ${result.message}`);
    }
  }
  throw new Error('Sign-in timed out.');
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(t);
      reject(new Error('Sign-in cancelled'));
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}