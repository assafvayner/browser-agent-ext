/**
 * Page agent content script: builds interactive-element snapshots, executes
 * actions, and renders the in-page agent overlay (DESIGN §5, §7).
 *
 * Runs in the isolated world; DOM events dispatched here DO trigger page
 * listeners (events cross worlds; only JS objects are isolated). The overlay
 * lives in a shadow root with pointer-events:none — purely a visual mirror;
 * we never touch the real cursor (decision D8).
 */
import type { ContentRequest, ContentResponse, OverlayCue, PageAction, PageElement } from '@/shared/protocol';

export default defineContentScript({
  matches: ['<all_urls>'],
  runAt: 'document_idle',
  main() {
    const page = new PageAgent();
    chrome.runtime.onMessage.addListener(
      (req: ContentRequest, _sender, sendResponse: (r: ContentResponse) => void) => {
        page
          .handle(req)
          .then(sendResponse)
          .catch((err) => sendResponse({ ok: false, error: String(err?.message ?? err) }));
        return true; // async response
      },
    );
  },
});

/* ------------------------------------------------------------------ */

const INTERACTIVE_SELECTOR = [
  'a[href]',
  'button',
  'input',
  'select',
  'textarea',
  'summary',
  '[contenteditable=""]',
  '[contenteditable="true"]',
  '[role="button"]',
  '[role="link"]',
  '[role="tab"]',
  '[role="menuitem"]',
  '[role="menuitemcheckbox"]',
  '[role="menuitemradio"]',
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="switch"]',
  '[role="combobox"]',
  '[role="option"]',
  '[role="searchbox"]',
  '[role="textbox"]',
  '[onclick]',
].join(',');

const MAX_ELEMENTS = 250;

class PageAgent {
  private refs = new Map<number, Element>();
  private refEpoch = 0;
  private overlay: Overlay | null = null;

  async handle(req: ContentRequest): Promise<ContentResponse> {
    switch (req.type) {
      case 'snapshot':
        return { ok: true, result: this.buildSnapshot(req.maxElements ?? MAX_ELEMENTS) };
      case 'action':
        return this.runAction(req.action);
      case 'overlay':
        this.overlay ??= new Overlay();
        this.overlay.cue(req.cue);
        return { ok: true };
    }
  }

  /* ---------------- snapshot ---------------- */

  private buildSnapshot(max: number): { epoch: number; elements: PageElement[] } {
    this.refs.clear();
    this.refEpoch++;
    const elements: PageElement[] = [];
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    const nodes = Array.from(document.querySelectorAll<HTMLElement>(INTERACTIVE_SELECTOR));
    for (const el of nodes) {
      if (elements.length >= max) break;
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      const visible =
        rect.width > 0 &&
        rect.height > 0 &&
        style.visibility !== 'hidden' &&
        style.display !== 'none' &&
        (el as HTMLInputElement).type !== 'hidden';
      if (!visible) continue;
      // Skip elements fully outside the viewport (they'll be scrolled into view on demand,
      // but keep the snapshot focused on what's renderable now).
      const inViewport = rect.bottom > 0 && rect.top < vh && rect.right > 0 && rect.left < vw;
      if (!inViewport) continue;

      const ref = elements.length + 1;
      this.refs.set(ref, el);
      elements.push({
        ref,
        tag: el.tagName.toLowerCase(),
        role: this.roleOf(el),
        name: this.accessibleName(el).slice(0, 160),
        breadcrumb: this.breadcrumbOf(el),
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        w: Math.round(rect.width),
        h: Math.round(rect.height),
        inViewport,
        kind: this.kindOf(el),
        checked:
          el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')
            ? el.checked
            : el.getAttribute('role') === 'checkbox'
              ? el.getAttribute('aria-checked') === 'true'
              : undefined,
        value:
          el instanceof HTMLInputElement &&
          (el.type === 'password' || el.getAttribute('autocomplete') === 'current-password')
            ? // Round-5 M4: never ship credential-field contents to a
              // third-party model provider.
              '••••••'
            : el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement
              ? el.value.slice(0, 80)
              : el instanceof HTMLSelectElement
                ? el.value
                : undefined,
      });
    }
    return { epoch: this.refEpoch, elements };
  }

  private roleOf(el: Element): string {
    const explicit = el.getAttribute('role');
    if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    if (tag === 'a') return 'link';
    if (tag === 'button') return 'button';
    if (tag === 'select') return 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'input') {
      const t = (el as HTMLInputElement).type;
      if (t === 'checkbox') return 'checkbox';
      if (t === 'radio') return 'radio';
      if (t === 'button' || t === 'submit') return 'button';
      return 'textbox';
    }
    if (tag === 'summary') return 'button';
    return tag;
  }

  private kindOf(el: Element): string {
    const role = this.roleOf(el);
    if (['textbox', 'combobox', 'checkbox', 'radio', 'switch', 'searchbox'].includes(role))
      return 'input';
    if (role === 'link') return 'link';
    return 'button';
  }

  private accessibleName(el: Element): string {
    const labelledby = el.getAttribute('aria-labelledby');
    if (labelledby) {
      const text = labelledby
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent?.trim() ?? '')
        .join(' ')
        .trim();
      if (text) return text;
    }
    const ariaLabel = el.getAttribute('aria-label');
    if (ariaLabel) return ariaLabel.trim();
    if (el instanceof HTMLInputElement) {
      const label = el.labels?.item(0);
      if (label) return label.textContent?.trim() || el.placeholder || el.name || '';
      return el.placeholder || el.name || el.title || '';
    }
    if (el instanceof HTMLButtonElement || el.tagName.toLowerCase() === 'a' || el.tagName.toLowerCase() === 'summary') {
      const text = (el.textContent ?? '').trim().replace(/\s+/g, ' ');
      if (text) return text;
      const imgAlt = el.querySelector('img')?.getAttribute('alt');
      if (imgAlt) return imgAlt;
      return el.getAttribute('title') ?? '';
    }
    const text = (el.textContent ?? '').trim().replace(/\s+/g, ' ');
    return text.slice(0, 160) || el.getAttribute('title') || el.getAttribute('name') || '';
  }

  private breadcrumbOf(el: Element): string | undefined {
    const parts: string[] = [];
    let node: Element | null = el.parentElement;
    let depth = 0;
    while (node && depth < 3) {
      const tag = node.tagName.toLowerCase();
      if (['form', 'nav', 'main', 'header', 'footer', 'aside', 'dialog'].includes(tag)) {
        const label =
          node.getAttribute('aria-label') ??
          (tag === 'form' ? node.getAttribute('name') : null) ??
          tag;
        parts.unshift(label);
      }
      node = node.parentElement;
      depth++;
    }
    return parts.length > 0 ? parts.join(' > ') : undefined;
  }

  /* ---------------- actions ---------------- */

  private resolve(ref: number): Element {
    const el = this.refs.get(ref);
    if (!el || !el.isConnected) {
      throw new Error(
        `Element ref ${ref} is stale or unknown — call get_page_snapshot again to refresh refs.`,
      );
    }
    return el;
  }

  private async runAction(action: PageAction): Promise<ContentResponse> {
    this.overlay ??= new Overlay();
    try {
      switch (action.kind) {
        case 'click': {
          const el = this.resolve(action.ref);
          this.cueForElement(el);
          await sleep(120); // let the ghost visibly arrive
          this.cueRipple(el);
          mouseSequence(el);
          return { ok: true, result: 'clicked' };
        }
        case 'type': {
          const el = this.resolve(action.ref);
          this.cueForElement(el);
          await sleep(80);
          typeInto(el, action.text, action.replace);
          if (action.submit) {
            this.cueRipple(el);
            keySequence(el, 'Enter');
            const form = el.closest('form');
            if (form && typeof (form as HTMLFormElement).requestSubmit === 'function') {
              (form as HTMLFormElement).requestSubmit();
            }
          }
          return { ok: true, result: 'typed' };
        }
        case 'select': {
          const el = this.resolve(action.ref);
          if (!(el instanceof HTMLSelectElement)) throw new Error('Element is not a <select>');
          this.cueForElement(el);
          const option =
            Array.from(el.options).find((o) => o.value === action.value) ??
            Array.from(el.options).find((o) =>
              o.textContent?.trim().toLowerCase().includes(action.value.toLowerCase()),
            );
          if (!option) throw new Error(`No matching option for "${action.value}"`);
          el.value = option.value;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return { ok: true, result: `selected ${option.value}` };
        }
        case 'press_key': {
          const el = action.ref !== undefined ? this.resolve(action.ref) : (document.activeElement ?? document.body);
          keySequence(el, action.key);
          // Round-7 hunt (browser F6): synthetic key events carry no default
          // action, so Enter never submits a form. Mirror the type path's
          // requestSubmit() compensation.
          if (action.key === 'Enter') {
            const form = el instanceof Element ? el.closest('form') : null;
            if (form && typeof (form as HTMLFormElement).requestSubmit === 'function') {
              (form as HTMLFormElement).requestSubmit();
            }
          }
          return { ok: true, result: `pressed ${action.key}` };
        }
        case 'scroll': {
          const amount = action.amount ?? 800;
          if (action.ref !== undefined) {
            const el = this.resolve(action.ref);
            el.scrollIntoView({ block: 'center', behavior: 'smooth' });
          } else {
            window.scrollBy({ top: action.direction === 'down' ? amount : -amount, behavior: 'smooth' });
          }
          await sleep(300);
          return { ok: true, result: 'scrolled' };
        }
        case 'hover': {
          const el = this.resolve(action.ref);
          this.cueForElement(el);
          const r = el.getBoundingClientRect();
          const cx = r.x + r.width / 2;
          const cy = r.y + r.height / 2;
          for (const type of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'mousemove']) {
            el.dispatchEvent(
              new PointerEvent(type, { bubbles: type !== 'pointerenter' && type !== 'mouseenter', clientX: cx, clientY: cy }),
            );
          }
          return { ok: true, result: 'hovered' };
        }
        case 'wait_for': {
          // Round-7 hunt (browser F5): no criterion = a guaranteed timeout
          // with a misleading message; fail fast instead.
          if (!action.text && !action.selector) {
            return { ok: false, error: 'wait_for requires text or selector' };
          }
          const timeout = Math.min(action.timeoutMs ?? 10_000, 30_000);
          const start = Date.now();
          while (Date.now() - start < timeout) {
            if (action.text && document.body.innerText.includes(action.text)) {
              return { ok: true, result: `text found: "${action.text}"` };
            }
            if (action.selector && document.querySelector(action.selector)) {
              return { ok: true, result: `selector matched: ${action.selector}` };
            }
            await sleep(250);
          }
          return { ok: false, error: `wait_for timed out after ${timeout}ms` };
        }
        case 'get_text': {
          const el = action.ref !== undefined ? this.resolve(action.ref) : document.body;
          const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
          return { ok: true, result: text.slice(0, 20_000) };
        }
      }
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  /* ---------------- overlay helpers ---------------- */

  private cueForElement(el: Element) {
    const r = el.getBoundingClientRect();
    this.overlay?.cue({ kind: 'move_to', x: r.x + r.width / 2, y: r.y + r.height / 2 });
    this.overlay?.cue({ kind: 'highlight', ref: -1, rect: { x: r.x, y: r.y, w: r.width, h: r.height } } as unknown as OverlayCue);
  }

  private cueRipple(el: Element) {
    const r = el.getBoundingClientRect();
    this.overlay?.cue({ kind: 'ripple', x: r.x + r.width / 2, y: r.y + r.height / 2 });
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function mouseSequence(el: Element) {
  const r = el.getBoundingClientRect();
  const cx = r.x + r.width / 2;
  const cy = r.y + r.height / 2;
  const base = { bubbles: true, cancelable: true, clientX: cx, clientY: cy, view: window };
  el.dispatchEvent(new PointerEvent('pointerdown', { ...base, pointerId: 1 }));
  el.dispatchEvent(new MouseEvent('mousedown', base));
  el.dispatchEvent(new PointerEvent('pointerup', { ...base, pointerId: 1 }));
  el.dispatchEvent(new MouseEvent('mouseup', base));
  el.dispatchEvent(new MouseEvent('click', base));
  (el as HTMLElement).focus?.();
}

function keySequence(el: Element, key: string) {
  const init = { bubbles: true, cancelable: true, key };
  (el as HTMLElement).focus?.();
  el.dispatchEvent(new KeyboardEvent('keydown', init));
  el.dispatchEvent(new KeyboardEvent('keypress', init));
  el.dispatchEvent(new KeyboardEvent('keyup', init));
}

/** Set a value on an input in a way framework state holders (React etc.) notice. */
function typeInto(el: Element, text: string, replace = false) {
  (el as HTMLElement).focus?.();
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    const proto =
      el instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    // Round-7 hunt (browser F3): replace sets the value outright; the old
    // append-only behavior turned "fill" into old+new on pre-filled fields.
    setter?.call(el, replace ? text : el.value + text);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  } else {
    // contenteditable & friends
    if (replace) document.execCommand?.('selectAll', false);
    document.execCommand?.('insertText', false, text);
  }
}

/* ------------------------------------------------------------------ */
/* Overlay: shadow-DOM, pointer-events none (badge excepted). Purely
   a visual mirror of dispatched events — real cursor untouched (D8).   */
/* ------------------------------------------------------------------ */

interface RectCue {
  kind: 'highlight';
  rect: { x: number; y: number; w: number; h: number };
}

class Overlay {
  private host: HTMLDivElement;
  private shadow: ShadowRoot;
  private ghost: HTMLDivElement;
  private highlight: HTMLDivElement;
  private badge: HTMLDivElement;
  private engaged = false;
  private reattachObserver: MutationObserver | null = null;
  private badgeButton: HTMLButtonElement;

  constructor() {
    this.host = document.createElement('div');
    this.host.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483647;pointer-events:none;';
    // M5 fix: closed shadow root (page JS can't rewrite badge/ghost contents).
    // Full protection is impossible from an isolated-world content script —
    // the host element itself can still be removed by page JS — so we also
    // watch for removal and re-attach. The overlay remains ADVISORY, not a
    // trust anchor (DESIGN §6/§7).
    this.shadow = this.host.attachShadow({ mode: 'closed' });
    this.shadow.innerHTML = `
      <style>
        .ghost { position:fixed; width:22px; height:22px; margin:-3px 0 0 -3px;
          transition: left .25s ease, top .25s ease; opacity:0;
          filter: drop-shadow(0 1px 2px rgba(0,0,0,.4)); }
        .ghost.on { opacity:.95; }
        .hl { position:fixed; border:2px solid #2563eb; border-radius:4px;
          box-shadow:0 0 0 4px rgba(37,99,235,.15); opacity:0; transition:opacity .15s; }
        .hl.on { opacity:1; }
        .ripple { position:fixed; width:12px; height:12px; margin:-6px 0 0 -6px;
          border-radius:50%; background:rgba(37,99,235,.5);
          animation:rip .5s ease-out forwards; }
        @keyframes rip { to { transform:scale(4); opacity:0; } }
        .badge { position:fixed; right:12px; bottom:12px; pointer-events:auto;
          display:flex; gap:8px; align-items:center;
          background:#111827; color:#f9fafb; font:12px system-ui,sans-serif;
          padding:6px 10px; border-radius:999px; box-shadow:0 2px 8px rgba(0,0,0,.35);
          max-width:40vw; }
        .badge .txt { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
        .badge .dot { width:8px; height:8px; border-radius:50%; background:#22c55e; }
        .badge button { all:initial; cursor:pointer; color:#fca5a5; font-weight:600; }
        .badge button:disabled { color:#6b7280; cursor:default; }
      </style>
      <svg class="ghost" viewBox="0 0 24 24"><path d="M4 2l16 8.5-7 1.8-3.8 6.7z" fill="#111827" stroke="#fff" stroke-width="1.4"/></svg>
      <div class="hl"></div>
      <div class="badge" hidden><span class="dot"></span><span class="txt">Agent is active</span><button title="Stop the agent">Stop</button></div>
    `;
    this.ghost = this.shadow.querySelector('.ghost')!;
    this.highlight = this.shadow.querySelector('.hl')!;
    this.badge = this.shadow.querySelector('.badge')!;
    this.badgeButton = this.badge.querySelector('button')!;
    this.badgeButton.addEventListener('click', () => {
      try {
        chrome.runtime.sendMessage({ type: 'overlay:stopRequested' });
      } catch {
        // Extension context invalidated (extension reloaded after this tab
        // loaded): the badge is stale DOM. Degrade honestly instead of
        // silently doing nothing.
        this.markStale();
      }
    });
    document.documentElement.appendChild(this.host);

    // M5 fix: re-attach if page JS removes the host.
    let reattaching = false;
    this.reattachObserver = new MutationObserver(() => {
      if (reattaching || this.host.isConnected) return;
      reattaching = true;
      document.documentElement.appendChild(this.host);
      setTimeout(() => (reattaching = false), 100);
    });
    this.reattachObserver.observe(document.documentElement, { childList: true, subtree: true });
  }

  cue(cue: OverlayCue | RectCue) {
    if ((cue as RectCue).rect) {
      const r = (cue as RectCue).rect;
      this.highlight.style.left = `${r.x}px`;
      this.highlight.style.top = `${r.y}px`;
      this.highlight.style.width = `${r.w}px`;
      this.highlight.style.height = `${r.h}px`;
      this.highlight.classList.add('on');
      setTimeout(() => this.highlight.classList.remove('on'), 1200);
      return;
    }
    switch (cue.kind) {
      case 'engage':
        this.engaged = true;
        this.badge.hidden = false;
        if (this.badgeButton) this.badgeButton.disabled = true; // idle until a run starts
        const txt = this.badge.querySelector('.txt');
        if (txt) txt.textContent = 'Agent available';
        this.ghost.classList.add('on');
        this.ghost.style.left = `${window.innerWidth - 60}px`;
        this.ghost.style.top = `${window.innerHeight - 60}px`;
        break;
      case 'disengage':
        this.engaged = false;
        this.badge.hidden = true;
        this.ghost.classList.remove('on');
        this.highlight.classList.remove('on');
        break;
      case 'move_to':
        if (!this.engaged) break;
        this.ghost.style.left = `${cue.x}px`;
        this.ghost.style.top = `${cue.y}px`;
        break;
      case 'ripple': {
        const rip = document.createElement('div');
        rip.className = 'ripple';
        rip.style.left = `${cue.x}px`;
        rip.style.top = `${cue.y}px`;
        this.shadow.appendChild(rip);
        setTimeout(() => rip.remove(), 600);
        break;
      }
      case 'status': {
        const txt = this.badge.querySelector('.txt');
        if (txt) txt.textContent = cue.text;
        // Stop only makes sense while a run is active; disable it otherwise so
        // a dead-looking button can't be mistaken for a broken one.
        if (this.badgeButton) this.badgeButton.disabled = cue.active !== true;
        break;
      }
      case 'highlight':
        break; // handled via rect above
    }
  }

  /** Badge DOM survived an extension reload; stop pretending we can act. */
  private markStale() {
    const txt = this.badge.querySelector('.txt');
    if (txt) txt.textContent = 'Reload this tab to reconnect';
    if (this.badgeButton) this.badgeButton.disabled = true;
  }
}