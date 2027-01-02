/**
 * Browser tool host (DESIGN §2). Thin, stateless-per-request service worker:
 * owns chrome.tabs / chrome.scripting / webfetch, enforces the permission
 * gate, relays overlay cues to content scripts. All agent-loop state lives
 * in the side panel.
 */
import type { BgToPanel, PanelToBg, TabInfo, ContentRequest } from '@/shared/protocol';
import { check, isDeniedUrl, SCOPED_TOOLS } from '@/lib/policy';
import { loadSettings, saveSettings } from '@/lib/settings';
import { BUILD_ID } from '@/lib/build-info';
import type { AppSettings } from '@/shared/types';
import {
  evictDocs,
  pageText,
  searchExcerpts,
  type StoredDoc,
} from '@/lib/webfetch';

const AGENT_TABS_KEY = 'agentOwnedTabIds';
const FETCHES_KEY = 'webfetchDocs';
const MAX_FETCH_BYTES = 2_000_000;
const WEBFETCH_EXCERPT_DEFAULT = 4000;

export default defineBackground(() => {
  chrome.runtime.onInstalled.addListener(() => {
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  });
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

  // H3 fix: tab ids are reused across sessions/tabs. Prune grants when a tab
  // goes away, and clear everything on browser startup (ids are meaningless
  // after a restart, so stale grants could otherwise hand the agent access
  // to an unrelated tab that inherits a recycled id).
  chrome.tabs.onRemoved.addListener((tabId) => {
    // Round-7 hunt (data F4): closing a window fires N onRemoved events ~
    // simultaneously; unserialized prune chains resurrect each other's ids.
    pruneChain = pruneChain
      .then(() => pruneRemovedTabs(tabId))
      .catch(() => {});
  });
  chrome.runtime.onStartup.addListener(() => {
    void chrome.storage.local.remove(AGENT_TABS_KEY);
    void (async () => {
      const settings = await loadSettings();
      settings.targetTabIds = [];
      await saveSettings(settings);
    })();
  });

  // Keyboard shortcut (manifest command 'toggle-sidepanel', suggested
  // Ctrl+Shift+E (Cmd on macOS); user-configurable at chrome://extensions/shortcuts).
  // The listener itself is the gesture-preserving path — see toggleSidePanel.
  chrome.commands.onCommand.addListener((command) => {
    if (command === 'toggle-sidepanel') toggleSidePanel();
  });

  chrome.runtime.onMessage.addListener((msg: PanelToBg, _sender, sendResponse) => {
    handleMessage(msg)
      .then((r) => sendResponse(r))
      .catch((err) =>
        sendResponse({ type: 'error', message: String((err as Error)?.message ?? err) } satisfies BgToPanel),
      );
    return true; // async
  });

  // Side-panel toggle state tracking (see toggleSidePanel): registrations
  // live here, inside defineBackground, like every other listener.
  chrome.tabs.onActivated.addListener((info) => {
    lastActiveTab = { tabId: info.tabId, windowId: info.windowId };
  });
  void chrome.tabs
    .query({ active: true, currentWindow: true })
    .then(([tab]) => {
      if (tab?.id !== undefined && tab.windowId !== undefined) {
        lastActiveTab = { tabId: tab.id, windowId: tab.windowId };
      }
    })
    .catch(() => {});
  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== 'sidepanel-liveness') return;
    panelOpen = true;
    port.onDisconnect.addListener(() => {
      panelOpen = false;
    });
  });
});

async function loadAgentTabs(): Promise<Set<number>> {
  const stored = await chrome.storage.local.get(AGENT_TABS_KEY);
  const raw = stored[AGENT_TABS_KEY];
  const ids = Array.isArray(raw) ? (raw as unknown[]).filter((t): t is number => typeof t === 'number') : [];
  return new Set(ids);
}

async function handleMessage(msg: PanelToBg): Promise<BgToPanel> {
  switch (msg.type) {
    case 'tabs:list': {
      const tabs = await chrome.tabs.query({});
      const owned = await loadAgentTabs();
      return {
        type: 'tabs:list',
        tabs: tabs.map(toTabInfo).map((t) => ({ ...t, agentOwned: owned.has(t.id) })),
      };
    }
    case 'tabs:getActive': {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      return { type: 'tabs:active', tab: tab ? toTabInfo(tab) : null };
    }
    case 'overlay:engage':
    case 'overlay:disengage':
    case 'overlay:status': {
      const req: ContentRequest =
        msg.type === 'overlay:status'
          ? { type: 'overlay', cue: { kind: 'status', text: msg.text, active: msg.active } }
          : { type: 'overlay', cue: { kind: msg.type === 'overlay:engage' ? 'engage' : 'disengage' } };
      const res = await sendToContent(msg.tabId, req);
      return { type: 'tool:result', callId: 'overlay', ok: res.ok, result: res.ok ? 'ok' : res.error };
    }
    case 'tool:execute':
      return executeTool(msg.call, msg.targetTabId, msg.approved ?? false);
    default:
      // Round-5 L4: never resolve with `undefined` — surface unknown types.
      return {
        type: 'error',
        message: `background: unhandled message type ${(msg as { type?: string }).type}`,
      };
  }
}

/* ---------------- side panel toggle ---------------- */

/**
 * Toggle the side panel for the last-active tab.
 *
 * Gesture contract: chrome.sidePanel.open() is rejected unless it runs in
 * response to a user gesture, and ANY await before it can invalidate that
 * gesture (observed on current Chrome: the command fired, open() threw).
 * So the open/close decision here is fully synchronous, using tracked state:
 *
 *  - panelOpen: the side panel page holds a 'sidepanel-liveness' port for its
 *    lifetime; connect = open, disconnect = closed. Covers icon-click and
 *    command opens alike.
 *  - lastActiveTab: kept current by tabs.onActivated, seeded at startup.
 *
 * runtime.getContexts (Chrome 116+) is demoted to an async self-heal that
 * reconciles panelOpen shortly after acting — never in the gesture path.
 * Closing needs Chrome 141+ (sidePanel.close); on older Chrome the toggle
 * can only open, as documented in README.
 */
let panelOpen = false;
let lastActiveTab: { tabId: number; windowId: number } | null = null;
// Serializes tab-prune read-modify-write chains (data F4).
let pruneChain: Promise<unknown> = Promise.resolve();

async function pruneRemovedTabs(tabId: number): Promise<void> {
  const owned = await loadAgentTabs();
  if (owned.delete(tabId)) {
    await chrome.storage.local.set({ [AGENT_TABS_KEY]: [...owned] });
  }
  const settings = await loadSettings();
  if (settings.targetTabIds.includes(tabId)) {
    settings.targetTabIds = settings.targetTabIds.filter((id) => id !== tabId);
    await saveSettings(settings);
  }
}

/** Reconcile tracked state with the real context list (desync safety net). */
function verifyPanelOpen(): void {
  const tab = lastActiveTab;
  if (!tab) return;
  setTimeout(() => {
    // Round-7 hunt (browser F7): reconcile over ALL windows — scoping to
    // lastActiveTab.windowId loses track of a panel open in another window.
    chrome.runtime
      .getContexts({ contextTypes: ['SIDE_PANEL'] })
      .then((ctxs) => {
        panelOpen = ctxs.length > 0;
      })
      .catch(() => {});
  }, 700);
}

function toggleSidePanel(): void {
  const tab = lastActiveTab;
  if (!tab) {
    console.warn('[browser-agent-ext] side panel toggle failed: no active tab tracked');
    return;
  }
  if (panelOpen) {
    panelOpen = false;
    try {
      const res = chrome.sidePanel.close?.({ tabId: tab.tabId, windowId: tab.windowId });
      Promise.resolve(res).catch((err) =>
        console.warn('[browser-agent-ext] side panel close failed:', err),
      );
    } catch (err) {
      console.warn('[browser-agent-ext] side panel close failed:', err);
    }
    verifyPanelOpen();
    return;
  }
  // Synchronous: no await between the command and open().
  chrome.sidePanel
    .open({ tabId: tab.tabId })
    .then(() => {
      panelOpen = true;
      verifyPanelOpen();
    })
    .catch((err) => {
      console.warn(`[browser-agent-ext] side panel toggle failed (build ${BUILD_ID}):`, err);
    });
}

function toTabInfo(tab: chrome.tabs.Tab): TabInfo {
  return { id: tab.id ?? -1, title: tab.title ?? '', url: tab.url ?? '', active: tab.active ?? false };
}

/* ---------------- tool execution ---------------- */

async function executeTool(
  call: { id: string; function: { name: string; arguments: string } },
  targetTabId?: number,
  approved?: boolean,
): Promise<BgToPanel> {
  const name = call.function.name;
  let args: Record<string, unknown> = {};
  try {
    args = call.function.arguments ? JSON.parse(call.function.arguments) : {};
  } catch {
    return { type: 'tool:result', callId: call.id, ok: false, result: `Invalid JSON arguments for ${name}` };
  }

  const settings = await loadSettings();
  const owned = await loadAgentTabs();

  // Resolve the URL of the target tab for the denylist. Round-6 hunt:
  // tab-less tools (webfetch, list_tabs, …) must NOT inherit the designated
  // tab's URL, or a tab parked on a denied origin (chrome://newtab) deadlocks
  // every tool including the ones that could navigate away.
  let url: string | undefined;
  if (targetTabId !== undefined && SCOPED_TOOLS.has(name)) {
    try {
      const tab = await chrome.tabs.get(targetTabId);
      url = tab.url ?? undefined;
    } catch {
      /* tab gone; gate will fail on scoping if needed */
    }
  }

  // H1 fix: close_tab is judged against the tab being CLOSED, not the target.
  let actionTabId: number | undefined;
  let actionTabOwned: boolean | undefined;
  if (name === 'close_tab' && args.tabId !== undefined) {
    actionTabId = Number(args.tabId);
    actionTabOwned = owned.has(actionTabId);
  }

  const decision = check({
    settings,
    toolName: name,
    args,
    targetTabId,
    agentOwnedTab: targetTabId !== undefined && owned.has(targetTabId),
    actionTabId,
    actionTabOwned,
    url,
  });

  const allow = decision.allow;
  if (allow === false) {
    // Structured denial (feedback #1): code + message + exact user action,
    // so the agent can relay precise instructions instead of guessing.
    return {
      type: 'tool:result',
      callId: call.id,
      ok: false,
      result: JSON.stringify({
        error: decision.code,
        message: decision.message,
        user_action: decision.userAction,
      }),
    };
  }
  if (allow === 'confirm' && !approved) {
    return {
      type: 'tool:result',
      callId: call.id,
      ok: false,
      result: '',
      needsConfirm: decision.reason,
    };
  }

  try {
    const result = await runTool(name, args, targetTabId, owned, settings);
    return { type: 'tool:result', callId: call.id, ok: true, result: stringify(result) };
  } catch (err) {
    return { type: 'tool:result', callId: call.id, ok: false, result: (err as Error).message };
  }
}

type RunResult = unknown;

async function runTool(
  name: string,
  args: Record<string, unknown>,
  targetTabId: number | undefined,
  owned: Set<number>,
  settings: AppSettings,
): Promise<RunResult> {
  switch (name) {
    case 'list_tabs': {
      // Feedback #2: per-tab ownership/target status, consistent and documented.
      const tabs = await chrome.tabs.query({});
      return tabs
        .filter((t) => t.id !== undefined)
        .map((t) => {
          const id = t.id!;
          const agentOwned = owned.has(id);
          const targeted = settings.targetTabIds.includes(id);
          return {
            id,
            title: t.title,
            url: t.url,
            agentOwned,
            targeted,
            controllable: agentOwned || targeted,
          };
        });
    }
    case 'open_tab': {
      const tab = await chrome.tabs.create({ url: String(args.url), active: true });
      if (tab.id !== undefined) {
        // Feedback #2: a tab the agent opens is immediately controllable AND
        // becomes the target (previously it was owned but never designated,
        // so page tools on it failed with the opaque ERR_NO_TARGET).
        owned.add(tab.id);
        await chrome.storage.local.set({ [AGENT_TABS_KEY]: [...owned] });
        if (!settings.targetTabIds.includes(tab.id)) {
          settings.targetTabIds = [...settings.targetTabIds, tab.id];
          await saveSettings(settings);
        }
        return {
          tabId: tab.id,
          controllable: true,
          note: 'New tab is under agent control and is now the target tab.',
        };
      }
      return { tabId: tab.id, controllable: false };
    }
    case 'wait_for_permission': {
      // Feedback #3: bounded poll until the user grants a tab, so the agent
      // can resume instead of failing identically forever.
      const timeoutMs = Math.min(Number(args.timeoutMs) || 10_000, 60_000);
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const fresh = await loadSettings();
        if (fresh.targetTabIds.length > 0) {
          const tabId = fresh.targetTabIds[fresh.targetTabIds.length - 1];
          return {
            granted: true,
            tabId,
            note: 'User granted agent control; page tools may now target this tab.',
          };
        }
        await new Promise((r) => setTimeout(r, 500));
      }
      return {
        granted: false,
        user_action:
          'Still no tab granted after the wait. Relay this to the user: focus the tab you want controlled and click "Use this tab" in the Browser Agent Ext side panel. Then retry wait_for_permission or the blocked tool.',
      };
    }
    case 'close_tab': {
      await chrome.tabs.remove(Number(args.tabId));
      owned.delete(Number(args.tabId));
      await chrome.storage.local.set({ [AGENT_TABS_KEY]: [...owned] });
      return { closed: args.tabId };
    }
    case 'navigate': {
      // M1 fix: navigate always targets the designated tab; no arbitrary tabId.
      if (targetTabId === undefined) throw new Error('No target tab designated');
      await chrome.tabs.update(targetTabId, { url: String(args.url) });
      return { navigating: args.url };
    }
    case 'webfetch':
      return webfetch(String(args.url), Number(args.maxChars) || WEBFETCH_EXCERPT_DEFAULT);
    case 'fill_and_submit': {
      // Feedback #4: convenience alias for the click→type→submit pattern.
      return sendToContentOrThrow(
        targetTabId,
        {
          type: 'action',
          action: {
            kind: 'type',
            ref: Number(args.ref),
            text: String(args.text),
            submit: true,
            // Round-7 hunt (browser F3): "fill" means replace — appending to
            // a pre-filled field produced old+new on submit.
            replace: true,
          },
        },
        name,
      );
    }
    case 'webfetch_read':
      return webfetchRead(String(args.fetchId), args);
    default: {
      // Page tools → content script.
      if (targetTabId === undefined) {
        throw new Error(`Tool ${name} requires a target tab`);
      }
      const contentReq = toContentRequest(name, args);
      const res = await sendToContent(targetTabId, contentReq);
      if (!res.ok) throw new Error(res.error);
      return res.result;
    }
  }
}

function toContentRequest(name: string, args: Record<string, unknown>): ContentRequest {
  switch (name) {
    case 'get_page_snapshot':
      return { type: 'snapshot' };
    case 'get_text':
      return { type: 'action', action: { kind: 'get_text', ref: args.ref as number | undefined } };
    case 'click':
      return { type: 'action', action: { kind: 'click', ref: Number(args.ref) } };
    case 'type_text':
      return {
        type: 'action',
        action: { kind: 'type', ref: Number(args.ref), text: String(args.text), submit: args.submit as boolean | undefined },
      };
    case 'select_option':
      return { type: 'action', action: { kind: 'select', ref: Number(args.ref), value: String(args.value) } };
    case 'press_key':
      return { type: 'action', action: { kind: 'press_key', key: String(args.key), ref: args.ref as number | undefined } };
    case 'scroll':
      return {
        type: 'action',
        action: {
          kind: 'scroll',
          direction: args.direction as 'up' | 'down',
          amount: args.amount as number | undefined,
          ref: args.ref as number | undefined,
        },
      };
    case 'hover':
      return { type: 'action', action: { kind: 'hover', ref: Number(args.ref) } };
    case 'wait_for':
      return {
        type: 'action',
        action: {
          kind: 'wait_for',
          text: args.text as string | undefined,
          selector: args.selector as string | undefined,
          timeoutMs: args.timeoutMs as number | undefined,
        },
      };
    default:
      throw new Error(`Unknown page tool: ${name}`);
  }
}

async function sendToContentOrThrow(
  targetTabId: number | undefined,
  req: ContentRequest,
  toolName: string,
): Promise<RunResult> {
  if (targetTabId === undefined) throw new Error('No target tab designated');
  const res = await sendToContent(targetTabId, req);
  if (!res.ok) throw new Error(res.error);
  return res.result;
}

async function sendToContent(
  tabId: number,
  req: ContentRequest,
): Promise<{ ok: true; result?: unknown } | { ok: false; error: string }> {
  try {
    const res = (await chrome.tabs.sendMessage(tabId, req)) as
      | { ok: true; result?: unknown }
      | { ok: false; error: string }
      | undefined;
    if (!res) {
      return {
        ok: false,
        error: JSON.stringify({
          error: 'ERR_NO_CONTENT_SCRIPT',
          message: 'No response from the page agent in this tab.',
          user_action:
            'Ask the user to reload the target tab once — the page agent only loads at page load, so tabs opened before installing/reloading the extension need one reload.',
        }),
      };
    }
    if (!res.ok) {
      const msg = res.error;
      // Stale refs are the common content-script failure; give the agent the
      // exact remedy (feedback #1).
      if (/stale|unknown/i.test(msg)) {
        return {
          ok: false,
          error: JSON.stringify({
            error: 'ERR_STALE_REF',
            message: msg,
            user_action: 'Call get_page_snapshot again to refresh ref ids, then retry the action.',
          }),
        };
      }
      return { ok: false, error: msg };
    }
    return res;
  } catch (err) {
    return { ok: false, error: `Content script error: ${(err as Error).message}` };
  }
}

/* ---------------- webfetch ---------------- */

/** MIME type without parameters, lowercased ('application/json; charset=x' → 'application/json'). */
function mimeOf(contentType: string): string {
  return (contentType.split(';')[0] ?? '').trim().toLowerCase();
}

/** Read a response body as text, cancelling once `cap` bytes are exceeded. */
async function readCapped(res: Response, cap: number): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return res.text();
  const dec = new TextDecoder();
  let out = '';
  let seen = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    seen += value.byteLength;
    if (seen > cap) {
      try {
        await reader.cancel();
      } catch {
        /* best effort */
      }
      throw new Error(`webfetch: document too large (> ${cap} bytes)`);
    }
    out += dec.decode(value, { stream: true });
  }
  return out + dec.decode();
}

async function webfetch(url: string, maxChars: number): Promise<RunResult> {
  if (!/^https?:\/\//i.test(url)) throw new Error('webfetch: only http(s) URLs');
  // Round-7 hunt (browser F2): the model controls maxChars; an unbounded or
  // negative value defeats the D15 context-window protection.
  maxChars = Math.min(Math.max(1, Math.trunc(maxChars) || WEBFETCH_EXCERPT_DEFAULT), 20_000);
  const res = await fetch(url, {
    redirect: 'follow',
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; BrowserAgentExt/0.1)' },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`webfetch: HTTP ${res.status}`);
  // Round-5 M1/L3: a redirect must not smuggle us onto a denylisted host,
  // and the size cap must bound what we READ, not just what we keep.
  if (isDeniedUrl(res.url)) throw new Error(`webfetch: redirected to denied host (${res.url})`);
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_FETCH_BYTES) {
    throw new Error(`webfetch: document too large (${declared} bytes > ${MAX_FETCH_BYTES})`);
  }
  const contentType = res.headers.get('content-type') ?? '';
  const raw = await readCapped(res, MAX_FETCH_BYTES);

  let title = '';
  let text = raw;
  const isHtml = contentType.includes('html') || /^\s*<(!doctype|html)/i.test(raw);
  if (isHtml) {
    let extracted = '';
    try {
      const doc = new DOMParser().parseFromString(raw, 'text/html');
      title = doc.querySelector('title')?.textContent?.trim() ?? '';
      doc.querySelectorAll('script,style,noscript,svg,iframe').forEach((n) => n.remove());
      const main = doc.querySelector('main, article, [role="main"]') ?? doc.body;
      extracted = (main?.textContent ?? '').replace(/\s+/g, ' ').trim();
    } catch {
      // Fallback if DOMParser is unavailable: strip tags with a regex.
      extracted = raw
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    }
    text = extracted;
  } else if (!mimeOf(contentType).startsWith('text/') && mimeOf(contentType) !== 'application/json') {
    // Round-6 user report: 'application/json; charset=utf-8' used to fail the
    // bare-equality check; compare the MIME type only, parameter-stripped.
    throw new Error(`webfetch: unsupported content type ${contentType || '(unknown)'}`);
  }

  const fetchId = `fetch_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const doc: StoredDoc = { fetchId, url: res.url || url, title, totalChars: text.length, text, fetchedAt: Date.now() };

  // M3 fix: evict by count AND cumulative size before writing.
  const stored = await chrome.storage.local.get(FETCHES_KEY);
  const docs = ((stored[FETCHES_KEY] as Record<string, StoredDoc>) ?? {}) as Record<string, StoredDoc>;
  docs[fetchId] = doc;
  const evicted = evictDocs(docs);
  await chrome.storage.local.set({ [FETCHES_KEY]: evicted });

  return {
    fetchId,
    url: doc.url,
    title,
    totalChars: text.length,
    excerpt: text.slice(0, maxChars),
    note:
      `Full document stored. Use webfetch_read with fetchId="${fetchId}" (offset/limitChars or query) to read more. ` +
      'webfetch has no cookies/session: if the page requires a logged-in account or session state, ' +
      'use the browser tools on a designated tab instead (feedback #5).',
  };
}

async function webfetchRead(fetchId: string, args: Record<string, unknown>): Promise<RunResult> {
  const stored = await chrome.storage.local.get(FETCHES_KEY);
  const docs = ((stored[FETCHES_KEY] as Record<string, StoredDoc>) ?? {}) as Record<string, StoredDoc>;
  const doc = docs[fetchId];
  if (!doc) throw new Error(`webfetch_read: unknown fetchId "${fetchId}" (documents are evicted when the store overflows)`);
  const text = doc.text ?? '';

  if (typeof args.query === 'string' && args.query.length > 0) {
    return { fetchId, ...searchExcerpts(text, args.query) };
  }
  return { fetchId, ...pageText(text, args.offset, args.limitChars ?? 4000) };
}

function stringify(result: unknown): string {
  if (typeof result === 'string') return result;
  return JSON.stringify(result);
}