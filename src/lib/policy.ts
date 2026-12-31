/**
 * Permission gate (DESIGN §6). Every tool execution funnels through check().
 * v1 = coarse "mostly full access" mode; the danger toggle (D6) removes
 * confirmations but never the denylist or target-tab scoping.
 *
 * Gate context carries the *effective* tab per action (H1 fix): close_tab is
 * judged against args.tabId's ownership, not the target tab's.
 */

import type { AppSettings } from '@/shared/types';

export type Decision =
  | { allow: true }
  | { allow: false; reason: string }
  | { allow: 'confirm'; reason: string };

/** Hard denylist: origins the agent may never touch, regardless of mode. */
const DENYLIST_PREFIXES = [
  'chrome://',
  'chrome-extension://',
  'devtools://',
  'chrome-webstore.google.com',
  'chromewebstore.google.com',
];

/** Tools that always require confirmation outside danger mode. */
const CONFIRM_TOOLS = new Set(['execute_script']);

/** Tools whose args.url must pass the denylist + scheme check (H2 fix). */
const URL_ARG_TOOLS = new Set(['navigate', 'open_tab']);

/** Tools that require a designated (or agent-owned) target tab. */
const SCOPED_TOOLS = new Set([
  'get_page_snapshot', 'get_text', 'click', 'type_text', 'select_option',
  'press_key', 'scroll', 'hover', 'wait_for', 'navigate',
]);

export interface GateContext {
  settings: AppSettings;
  toolName: string;
  args: Record<string, unknown>;
  /** The agent's designated target tab (if any). */
  targetTabId?: number;
  /** True if the target tab was opened by the agent (inherits access). */
  agentOwnedTab?: boolean;
  /**
   * The tab this action actually acts on. For close_tab this is args.tabId
   * (NOT the target tab — H1 fix). Undefined for tab-less tools.
   */
  actionTabId?: number;
  /** True if actionTab was opened by the agent. */
  actionTabOwned?: boolean;
  /** Current URL of the target/action tab, for denylist checks. */
  url?: string;
}

/** True if a URL is on the denylist (prefix match on origin-ish prefixes). */
export function isDeniedUrl(url: string): boolean {
  return DENYLIST_PREFIXES.some((prefix) => url.startsWith(prefix) || url.includes(prefix));
}

/** True if the URL is fetchable/navigable by the agent (http/https only). */
export function isHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

export function check(ctx: GateContext): Decision {
  const { settings, toolName, args, targetTabId, agentOwnedTab, actionTabOwned, url } = ctx;

  // 1. Denylist + scheme restrictions (always, regardless of danger mode).
  if (url && isDeniedUrl(url)) {
    return { allow: false, reason: `Blocked by denylist: ${url}` };
  }
  if (URL_ARG_TOOLS.has(toolName)) {
    const u = typeof args.url === 'string' ? args.url : '';
    if (!u) {
      return { allow: false, reason: `${toolName} requires a url argument` };
    }
    if (isDeniedUrl(u)) {
      return { allow: false, reason: `Blocked by denylist: ${u}` };
    }
    if (!isHttpUrl(u)) {
      return { allow: false, reason: `${toolName}: only http(s) URLs are allowed` };
    }
  }

  // 2. Tools that always confirm (unless danger mode).
  if (CONFIRM_TOOLS.has(toolName) && !settings.dangerMode) {
    return { allow: 'confirm', reason: `${toolName} always requires confirmation` };
  }

  // 3. Closing tabs the agent didn't open — judged against the CLOSING tab (H1 fix).
  if (toolName === 'close_tab' && !actionTabOwned && !settings.dangerMode) {
    return { allow: 'confirm', reason: 'Closing a tab the agent did not open' };
  }

  // 4. Target-tab scoping for page actions + navigation (M1 fix: navigate is
  //    scoped too; it no longer accepts an arbitrary args.tabId).
  if (SCOPED_TOOLS.has(toolName)) {
    if (targetTabId === undefined) {
      return { allow: false, reason: 'No target tab designated — use "Let agent use this tab"' };
    }
    if (!agentOwnedTab && !settings.targetTabIds.includes(targetTabId)) {
      return {
        allow: false,
        reason: 'Tab not designated — user must grant access via "Let agent use this tab"',
      };
    }
  }

  return { allow: true };
}