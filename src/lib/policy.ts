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
  | {
      allow: false;
      /** Machine-readable code, e.g. ERR_NO_TARGET (feedback #1). */
      code: string;
      message: string;
      /** Exact human-facing action the user must take (relay verbatim). */
      userAction: string;
    }
  | { allow: 'confirm'; reason: string };

const USER_ACTION_GRANT_TAB =
  'Ask the user to focus the tab they want you to control, then click ' +
  '"Use this tab" in the Browser Agent Ext side panel (the 🎯 chip appears when granted).';

/** Hard denylist: origins the agent may never touch, regardless of mode. */
const DENYLIST_PREFIXES = [
  'chrome://',
  'chrome-extension://',
  'devtools://',
  'chrome-webstore.google.com',
  'chromewebstore.google.com',
];

/** Tools that always require confirmation outside danger mode. */
export const CONFIRM_TOOLS = new Set(['execute_script']);

/**
 * Tools whose args.url must pass the denylist + scheme check (H2 fix).
 * webfetch belongs here too (round-5 M1): the denylist applies "in any mode"
 * per DESIGN §6, and fetching a denied origin's content is the same act as
 * opening it.
 */
export const URL_ARG_TOOLS = new Set(['navigate', 'open_tab', 'webfetch']);

/** Tools that need no target tab at all (classification cross-check, tests). */
export const TABLESS_TOOLS = new Set([
  'webfetch', 'webfetch_read', 'list_tabs', 'open_tab', 'close_tab', 'wait_for_permission',
]);

/** Tools that require a designated (or agent-owned) target tab. */
export const SCOPED_TOOLS = new Set([
  'get_page_snapshot', 'get_text', 'click', 'type_text', 'select_option',
  'press_key', 'scroll', 'hover', 'wait_for', 'navigate', 'fill_and_submit',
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
    return {
      allow: false,
      code: 'ERR_DENIED_DOMAIN',
      message: `Blocked by denylist: ${url}`,
      userAction:
        'The agent is never allowed to touch this origin, in any mode. Ask the user for an alternative task.',
    };
  }
  if (URL_ARG_TOOLS.has(toolName)) {
    const u = typeof args.url === 'string' ? args.url : '';
    if (!u) {
      return {
        allow: false,
        code: 'ERR_MISSING_ARG',
        message: `${toolName} requires a url argument`,
        userAction: 'None — retry the tool with a url argument.',
      };
    }
    if (isDeniedUrl(u)) {
      return {
        allow: false,
        code: 'ERR_DENIED_DOMAIN',
        message: `Blocked by denylist: ${u}`,
        userAction:
          'The agent is never allowed to touch this origin, in any mode. Ask the user for an alternative task.',
      };
    }
    if (!isHttpUrl(u)) {
      return {
        allow: false,
        code: 'ERR_BAD_URL_SCHEME',
        message: `${toolName}: only http(s) URLs are allowed`,
        userAction: 'None — retry with an http(s) URL.',
      };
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
      return {
        allow: false,
        code: 'ERR_NO_TARGET',
        message: 'No target tab is designated.',
        userAction: USER_ACTION_GRANT_TAB,
      };
    }
    if (!agentOwnedTab && !settings.targetTabIds.includes(targetTabId)) {
      return {
        allow: false,
        code: 'ERR_TAB_NOT_DESIGNATED',
        message: `Tab ${targetTabId} has not been granted to the agent.`,
        userAction: USER_ACTION_GRANT_TAB,
      };
    }
  }

  return { allow: true };
}