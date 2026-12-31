# Proposal: prefill support for the OAuth device flow page

**Context:** Browser Agent Ext (open-source Chrome extension) implements
"Sign in with Hugging Face" via the RFC 8628 device flow
(`POST https://huggingface.co/oauth/device` → user visits
`https://hf.co/oauth/device` and types the code). Today the user must
transcribe an 8-character code by hand. This document describes the standard
way to remove that step.

## Current behavior (verified Dec 2026)

`POST /oauth/device` with `client_id` (+ `scope`) returns:

```json
{
  "device_code": "…",
  "user_code": "SSOT-VB9A",
  "verification_uri": "https://hf.co/oauth/device",
  "expires_in": 300
}
```

No `verification_uri_complete`. The device page does not appear to read a
`?user_code=` query parameter (tested; the field is simply ignored).

## The standard (RFC 8628) fix — server side

RFC 8628 §3.3.1 defines an **optional** response field for exactly this:

> `verification_uri_complete` — OPTIONAL. The verification URI includes the
> `user_code`, which allows the user to skip the step of entering the code.

Two complementary changes, either of which helps; both together are ideal:

1. **Return `verification_uri_complete` from `POST /oauth/device`:**

   ```json
   {
     "device_code": "…",
     "user_code": "SSOT-VB9A",
     "verification_uri": "https://hf.co/oauth/device",
     "verification_uri_complete": "https://hf.co/oauth/device?user_code=SSOT-VB9A",
     "expires_in": 300
   }
   ```

   This is what GitHub, Google, and other major providers do (GitHub uses
   `https://github.com/login/device?user_code=…`). Clients that honor the
   field open it directly; clients that don't ignore it (it's optional).

2. **Make the device page read `user_code` from the query string** and
   prefill (and ideally auto-submit) the code field when present. This also
   makes the flow work for users who copy-paste a full URL from anywhere.

   Security notes for the page implementation:
   - The code is short-lived (5 min) and only useful to whoever holds the
     matching `device_code`; prefilling it does not weaken the flow. The
     user still explicitly authorizes on the page.
   - Validate/normalize the parameter (expected format `[A-Z0-9]{4}-?[A-Z0-9]{4}`)
     and never reflect it into the DOM unsanitized (XSS).
   - Optionally: when the code is present and valid, focus the authorize
     button rather than auto-submitting, to keep the user in the loop.

## Client-side interim behavior (Browser Agent Ext)

Until/unless the server adds the field, the extension:
- opens `verification_uri` in a new tab,
- copies `user_code` to the clipboard at flow start (with a manual Copy
  button as fallback), so the user pastes instead of types.

The extension will automatically start opening `verification_uri_complete`
when it appears in the response, with no client change needed beyond reading
the field.

## References

- RFC 8628 §3.3.1 (Device Authorization Response):
  https://www.rfc-editor.org/rfc/rfc8628#section-3.3.1
- GitHub device flow (uses `?user_code=`):
  https://github.com/settings/tokens → device flow guidance
- HF OAuth docs: https://huggingface.co/docs/hub/oauth