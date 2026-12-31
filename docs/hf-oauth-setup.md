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
   - **Scopes**: `openid`, `profile`, `inference-api` (the code in
     `src/lib/auth/hf-oauth.ts` requests exactly these).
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

## 3. Endpoints — VERIFIED (Dec 2026)

- Device code: `POST https://huggingface.co/oauth/device` with `client_id` (+ `scope`).
  Returns `{ device_code, user_code, verification_uri, expires_in }`;
  `verification_uri` is `https://hf.co/oauth/device`.
- Token: `POST https://huggingface.co/oauth/token` with
  `grant_type=urn:ietf:params:oauth:grant-type:device_code`, `device_code`, `client_id`.
  Public apps (no secret) work as-is.
- Access tokens expire after **8 hours** by default; the device flow also returns a
  **refresh token** (3 months of inactivity) — stored in `ProviderConfig.oauth.refreshToken`
  for future auto-refresh (re-sign-in works meanwhile).
- Scope `inference-api` = "Make inference requests to Inference Providers on behalf of
  the user" (confirmed in HF docs' scope list).

## Fallback

Users can always paste a classic or fine-grained HF token in Settings; the OAuth
path is a convenience, not a requirement.