/**
 * Auto-fills the device code on Hugging Face's OAuth device page
 * (https://hf.co/oauth/device) while a "Sign in with Hugging Face" flow is
 * pending in the extension.
 *
 * HF's page is an SPA behind a WAF and its DOM can change, so this is
 * deliberately defensive: it only acts when the extension has a non-expired
 * pending code, polls briefly for the input (SPA renders late), handles both
 * a single input and segmented inputs, fills via native setters + events
 * (framework-friendly), and clicks the submit button. If anything doesn't
 * match, it does nothing — the user types the code manually as before.
 */
import { PENDING_DEVICE_CODE_KEY } from '@/lib/auth/hf-oauth';

const LOG = '[browser-agent-ext]';

export default defineContentScript({
  matches: ['https://huggingface.co/oauth/device*', 'https://hf.co/oauth/device*'],
  runAt: 'document_idle',
  main() {
    void autoFill();
  },
});

interface PendingCode {
  userCode: string;
  expiresAt?: number;
}

async function autoFill(): Promise<void> {
  const stored = await chrome.storage.local.get(PENDING_DEVICE_CODE_KEY);
  const pending = stored[PENDING_DEVICE_CODE_KEY] as PendingCode | undefined;
  if (!pending?.userCode) return; // no sign-in in flight from the extension
  if (pending.expiresAt && pending.expiresAt < Date.now()) {
    await chrome.storage.local.remove(PENDING_DEVICE_CODE_KEY);
    return;
  }

  const target = await waitForInput(10_000);
  if (!target) {
    console.warn(LOG, 'HF device page: no code input found — enter the code manually');
    return;
  }

  fill(pending.userCode, target);
  void clickSubmitWhenReady();
  console.log(LOG, 'device code auto-filled on HF device page');
}

/* ---------------- input discovery ---------------- */

type InputTarget =
  | { kind: 'single'; el: HTMLInputElement }
  | { kind: 'segmented'; els: HTMLInputElement[] };

async function waitForInput(timeoutMs: number): Promise<InputTarget | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const target = findInput();
    if (target) return target;
    await sleep(300);
  }
  return null;
}

function isVisible(el: HTMLInputElement): boolean {
  const r = el.getBoundingClientRect();
  const s = getComputedStyle(el);
  return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
}

function findInput(): InputTarget | null {
  const inputs = Array.from(document.querySelectorAll<HTMLInputElement>('input')).filter(
    (i) => isVisible(i) && !i.disabled && !i.readOnly && ['text', 'tel', 'none', ''].includes(i.type),
  );
  if (inputs.length === 0) return null;
  // Segmented layout (e.g. four 2-char boxes): all inputs short maxlength.
  if (
    inputs.length >= 3 &&
    inputs.every((i) => i.maxLength > 0 && i.maxLength <= 4)
  ) {
    return { kind: 'segmented', els: inputs.slice(0, 4) };
  }
  return { kind: 'single', el: inputs[0]! };
}

/* ---------------- filling ---------------- */

function fill(code: string, target: InputTarget): void {
  if (target.kind === 'segmented') {
    const parts = code.split('-');
    target.els.forEach((el, i) => {
      const part = parts[i] ?? '';
      if (el.value !== part) setValue(el, part);
    });
    return;
  }
  const el = target.el;
  // Match the input's capacity: 8 chars → bare code; 9+ (or unlimited) → with hyphen.
  const value = el.maxLength === 8 ? code.replace('-', '') : code;
  if (el.value.trim() === '') setValue(el, value); // don't clobber user typing
}

/** Set a value in a way framework state holders (React/Svelte/Vue) notice. */
function setValue(el: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  el.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: value.slice(-1) }));
}

/* ---------------- submit ---------------- */

async function clickSubmitWhenReady(): Promise<void> {
  // The submit button may render after the inputs; wait briefly for it.
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const btn = findSubmit();
    if (btn && !btn.disabled) {
      btn.click();
      return;
    }
    await sleep(300);
  }
}

function findSubmit(): HTMLButtonElement | null {
  const typed = document.querySelector<HTMLButtonElement>('button[type="submit"]');
  if (typed) return typed;
  return (
    Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      /continue|submit|next|verify|authorize|approve|sign in/i.test(b.textContent ?? ''),
    ) ?? null
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}