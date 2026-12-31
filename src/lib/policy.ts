/**
 * Permission gate (DESIGN §6). Every tool execution funnels through check().
 * v1 = coarse "mostly full access" mode; the danger toggle (D6) removes
 * confirmations but never the denylist or target-tab scoping.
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

export interface GateContext {
  settings: AppSettings;
  toolName: string;
  args: Record<string, unknown>;
  /** The tab the action would execute in (if any). */
  targetTabId?: number;
  /** True if the agent opened this tab itself (inherits access). */
  agentOwnedTab?: boolean;
  url?: string;
}

export function check(ctx: GateContext): Decision {
  const { settings, toolName, args, targetTabId, agentOwnedTab, url } = ctx;

  // 1. Denylist (always).
  if (url) {
    for (const prefix of DENYLIST_PREFIXES) {
      if (url.startsWith(prefix) || url.includes(prefix)) {
        return { allow: false, reason: `Blocked by denylist: ${prefix}` };
      }
    }
  }
  if (toolName === 'navigate' && typeof args.url === 'string') {
    for (const prefix of DENYLIST_PREFIXES) {
      if (args.url.startsWith(prefix)) {
        return { allow: false, reason: `Blocked by denylist: ${prefix}` };
      }
    }
  }

  // 2. Tools that always confirm (unless danger mode).
  if (CONFIRM_TOOLS.has(toolName) && !settings.dangerMode) {
    return { allow: 'confirm', reason: `${toolName} always requires confirmation` };
  }

  // 3. Closing tabs the agent didn't open.
  if (toolName === 'close_tab' && !agentOwnedTab && !settings.dangerMode) {
    return { allow: 'confirm', reason: 'Closing a tab the agent did not open' };
  }

  // 4. Target-tab scoping for page actions (always — defines *what* it may touch).
  const pageTools = new Set([
    'get_page_snapshot', 'click', 'type_text', 'select_option', 'press_key',
    'scroll', 'hover', 'wait_for', 'read_selection', 'screenshot', 'get_text',
  ]);
  if (pageTools.has(toolName)) {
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