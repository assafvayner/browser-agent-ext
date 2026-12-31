# Setting up "Sign in with Hugging Face" (OAuth)

The extension obtains Hugging Face Inference Provider tokens via an OAuth 2.0
**device-code flow** with a **public client** (no client secret, no backend, no
redirect URI). One-time setup:

## 1. Register a public OAuth app

1. Go to https://huggingface.co/settings (Account Settings → OAuth apps; see
   https://huggingface.co/docs/hub/oauth).
2. Create a new OAuth app:
   - **Name**: Browser Agent Ext (anything).
   - **Redirect URIs**: none needed for device flow (add one only if you later
     enable the PKCE fallback).
   - **Scopes**: `openid`, `profile`, plus the inference-provider scope
     (verify the exact scope name against HF docs at implementation time;
     `inference-api` is the current placeholder — the code in
     `src/lib/auth/hf-oauth.ts` uses `HF_OAUTH_SCOPE`).
   - **Client secret**: choose **none / delete the secret** → public app
     (PKCE / device-code only).
3. Copy the **Client ID**.

## 2. Configure the client id

Either:

- set it in `.env` (WXT public env var):

  ```
  WXT_PUBLIC_HF_OAUTH_CLIENT_ID=hf_oauth_xxx...
  ```

- or paste it as the default in `src/lib/auth/hf-oauth.ts` (`HF_OAUTH_CLIENT_ID`).

## 3. Verify the device-flow endpoints (M0 task)

The implementation targets `https://huggingface.co/oauth/device/code` and
`https://huggingface.co/oauth/token` with grant
`urn:ietf:params:oauth:grant-type:device_code`, per HF's OAuth docs. During M0,
verify against the live server (and HF's OIDC metadata at
`https://huggingface.co/hfoauth/.well-known/openid-configuration` if present).
If device flow is unavailable for public apps, implement the **auth-code + PKCE**
fallback (register a redirect URI, e.g. an extension page, and swap
`startDeviceFlow`/`pollDeviceToken` for an authorize-redirect flow) — the rest of
the token plumbing (`ProviderConfig.oauth`) is unchanged.

## Fallback

Users can always paste a classic or fine-grained HF token in Settings; the OAuth
path is a convenience, not a requirement.