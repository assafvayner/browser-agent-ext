/**
 * Browser tool host (DESIGN §2). Thin, stateless-per-request service worker:
 * owns chrome.tabs / chrome.scripting / webfetch, enforces the permission
 * gate, relays overlay cues to content scripts. All agent-loop state lives
 * in the side panel.
 */
import type { BgToPanel, PanelToBg, TabInfo, ContentRequest } from '@/shared/protocol';
import { DEFAULT_SETTINGS, type AppSettings } from '@/shared/types';
import { check } from '@/lib/policy';

const AGENT_TABS_KEY = 'agentOwnedTabIds';
const FETCHES_KEY = 'webfetchDocs';
const MAX_FETCH_DOCS = 10;
const MAX_FETCH_BYTES = 2_000_000;
const WEBFETCH_EXCERPT_DEFAULT = 4000;

export default defineBackground(() => {
  chrome.runtime.onInstalled.addListener(() => {
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  });
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

  chrome.runtime.onMessage.addListener((msg: PanelToBg, _sender, sendResponse) => {
    handleMessage(msg)
      .then((r) => sendResponse(r))
      .catch((err) =>
        sendResponse({ type: 'error', message: String((err as Error)?.message ?? err) } satisfies BgToPanel),
      );
    return true; // async
  });
});

async function loadSettings(): Promise<AppSettings> {
  const stored = await chrome.storage.local.get('settings');
  return { ...structuredClone(DEFAULT_SETTINGS), ...(stored['settings'] ?? {}) };
}

async function loadAgentTabs(): Promise<Set<number>> {
  const stored = await chrome.storage.local.get(AGENT_TABS_KEY);
  return new Set((stored[AGENT_TABS_KEY] as number[] | undefined) ?? []);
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
          ? { type: 'overlay', cue: { kind: 'status', text: msg.text } }
          : { type: 'overlay', cue: { kind: msg.type === 'overlay:engage' ? 'engage' : 'disengage' } };
      const res = await sendToContent(msg.tabId, req);
      return { type: 'tool:result', callId: 'overlay', ok: res.ok, result: res.ok ? 'ok' : res.error };
    }
    case 'tool:execute':
      return executeTool(msg.call, msg.targetTabId, msg.approved ?? false);
  }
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

  // Resolve the URL of the target tab for the denylist.
  let url: string | undefined;
  if (targetTabId !== undefined) {
    try {
      const tab = await chrome.tabs.get(targetTabId);
      url = tab.url ?? undefined;
    } catch {
      /* tab gone; gate will fail on scoping if needed */
    }
  }

  const decision = check({
    settings,
    toolName: name,
    args,
    targetTabId,
    agentOwnedTab: targetTabId !== undefined && owned.has(targetTabId),
    url,
  });

  const allow = decision.allow;
  if (allow === false) {
    return { type: 'tool:result', callId: call.id, ok: false, result: `Denied: ${decision.reason}` };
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
    const result = await runTool(name, args, targetTabId, owned);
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
): Promise<RunResult> {
  switch (name) {
    case 'list_tabs': {
      const tabs = await chrome.tabs.query({});
      return tabs
        .filter((t) => t.id !== undefined)
        .map((t) => ({ id: t.id, title: t.title, url: t.url, agentOwned: owned.has(t.id!) }));
    }
    case 'open_tab': {
      const tab = await chrome.tabs.create({ url: String(args.url), active: true });
      if (tab.id !== undefined) {
        owned.add(tab.id);
        await chrome.storage.local.set({ [AGENT_TABS_KEY]: [...owned] });
      }
      return { tabId: tab.id, note: 'New tab is under agent control.' };
    }
    case 'close_tab': {
      await chrome.tabs.remove(Number(args.tabId));
      owned.delete(Number(args.tabId));
      await chrome.storage.local.set({ [AGENT_TABS_KEY]: [...owned] });
      return { closed: args.tabId };
    }
    case 'navigate': {
      const tabId = args.tabId !== undefined ? Number(args.tabId) : targetTabId;
      if (tabId === undefined) throw new Error('No tab to navigate (no target tab designated)');
      await chrome.tabs.update(tabId, { url: String(args.url) });
      return { navigating: args.url };
    }
    case 'webfetch':
      return webfetch(String(args.url), Number(args.maxChars) || WEBFETCH_EXCERPT_DEFAULT);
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

async function sendToContent(
  tabId: number,
  req: ContentRequest,
): Promise<{ ok: true; result?: unknown } | { ok: false; error: string }> {
  try {
    const res = (await chrome.tabs.sendMessage(tabId, req)) as
      | { ok: true; result?: unknown }
      | { ok: false; error: string }
      | undefined;
    if (!res) return { ok: false, error: 'No response from page agent (is the content script loaded? try reloading the tab)' };
    return res;
  } catch (err) {
    return { ok: false, error: `Content script error: ${(err as Error).message}` };
  }
}

/* ---------------- webfetch ---------------- */

async function webfetch(url: string, maxChars: number): Promise<RunResult> {
  if (!/^https?:\/\//i.test(url)) throw new Error('webfetch: only http(s) URLs');
  const res = await fetch(url, {
    redirect: 'follow',
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; BrowserAgentExt/0.1)' },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`webfetch: HTTP ${res.status}`);
  const contentType = res.headers.get('content-type') ?? '';
  const raw = await res.text();
  if (raw.length > MAX_FETCH_BYTES) {
    throw new Error(`webfetch: document too large (${raw.length} chars > ${MAX_FETCH_BYTES})`);
  }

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
  } else if (!contentType.startsWith('text/') && contentType !== 'application/json') {
    throw new Error(`webfetch: unsupported content type ${contentType || '(unknown)'}`);
  }

  const fetchId = `fetch_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const doc = { fetchId, url: res.url || url, title, totalChars: text.length, text, fetchedAt: Date.now() };

  // Bounded store: keep the most recent MAX_FETCH_DOCS.
  const stored = await chrome.storage.local.get(FETCHES_KEY);
  const docs = ((stored[FETCHES_KEY] as Record<string, unknown>) ?? {}) as Record<string, unknown>;
  docs[fetchId] = doc;
  const keys = Object.keys(docs);
  for (const k of keys.slice(0, Math.max(0, keys.length - MAX_FETCH_DOCS))) delete docs[k];
  await chrome.storage.local.set({ [FETCHES_KEY]: docs });

  return {
    fetchId,
    url: doc.url,
    title,
    totalChars: text.length,
    excerpt: text.slice(0, maxChars),
    note: `Full document stored. Use webfetch_read with fetchId="${fetchId}" (offset/limitChars or query) to read more.`,
  };
}

async function webfetchRead(fetchId: string, args: Record<string, unknown>): Promise<RunResult> {
  const stored = await chrome.storage.local.get(FETCHES_KEY);
  const docs = ((stored[FETCHES_KEY] as Record<string, unknown>) ?? {}) as Record<string, Record<string, unknown>>;
  const doc = docs[fetchId];
  if (!doc) throw new Error(`webfetch_read: unknown fetchId "${fetchId}" (documents are evicted after ${MAX_FETCH_DOCS} fetches)`);
  const text = String(doc.text ?? '');

  if (typeof args.query === 'string' && args.query.length > 0) {
    const q = args.query.toLowerCase();
    const excerpts: string[] = [];
    let from = 0;
    while (excerpts.length < 5) {
      const idx = text.toLowerCase().indexOf(q, from);
      if (idx === -1) break;
      excerpts.push(`[offset ${idx}] …${text.slice(Math.max(0, idx - 100), idx + q.length + 200)}…`);
      from = idx + q.length;
    }
    return {
      fetchId,
      query: args.query,
      matches: excerpts.length,
      excerpts,
      truncated: text.toLowerCase().split(q).length - 1 > excerpts.length,
    };
  }

  const offset = Number(args.offset ?? 0);
  const limit = Math.min(Number(args.limitChars ?? 4000), 20_000);
  return {
    fetchId,
    offset,
    returnedChars: Math.min(limit, text.length - offset),
    totalChars: text.length,
    text: text.slice(offset, offset + limit),
    hasMore: offset + limit < text.length,
  };
}

function stringify(result: unknown): string {
  if (typeof result === 'string') return result;
  return JSON.stringify(result);
}