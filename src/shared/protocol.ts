/**
 * Typed message protocol: sidepanel ⇄ background (tool host) ⇄ content script.
 * Chrome only in v1, so plain chrome.runtime messaging with discriminated unions.
 */

import type { ToolCall } from './types';

/* ---------- sidepanel → background ---------- */

export type PanelToBg =
  | { type: 'tool:execute'; call: ToolCall; targetTabId?: number; approved?: boolean }
  | { type: 'tabs:list' }
  | { type: 'tabs:getActive' }
  | { type: 'overlay:engage'; tabId: number }
  | { type: 'overlay:disengage'; tabId: number }
  | { type: 'overlay:status'; tabId: number; text: string; active?: boolean };

/* ---------- background → sidepanel ---------- */

export type BgToPanel =
  | { type: 'tool:result'; callId: string; ok: boolean; result: string; needsConfirm?: string }
  | { type: 'tabs:list'; tabs: TabInfo[] }
  | { type: 'tabs:active'; tab: TabInfo | null }
  | { type: 'error'; message: string };

/** Panel → content-script stop request relayed from the in-page badge. */
export type OverlayStopRequest = { type: 'overlay:stopRequested' };

export interface TabInfo {
  id: number;
  title: string;
  url: string;
  active: boolean;
  /** true if the agent opened it (inherits access) */
  agentOwned?: boolean;
}

/* ---------- background ⇄ content script ---------- */

export type ContentRequest =
  | { type: 'snapshot'; maxElements?: number }
  | { type: 'action'; action: PageAction }
  | { type: 'overlay'; cue: OverlayCue };

export type ContentResponse =
  | { ok: true; result?: unknown }
  | { ok: false; error: string };

/** One interactive element in a page snapshot. */
export interface PageElement {
  /** Stable within one snapshot; resolved to a live element at action time. */
  ref: number;
  tag: string;
  role: string;
  /** Accessible name (aria-label / text / placeholder / alt). */
  name: string;
  /** Short ancestry breadcrumb, e.g. "form > search". */
  breadcrumb?: string;
  /** Viewport-relative bbox. */
  x: number;
  y: number;
  w: number;
  h: number;
  /** Element is within the visible viewport. */
  inViewport: boolean;
  /** 'input' | 'button' | 'link' | 'other' */
  kind: string;
  checked?: boolean;
  value?: string;
}

export type PageAction =
  | { kind: 'click'; ref: number }
  | { kind: 'type'; ref: number; text: string; submit?: boolean; replace?: boolean }
  | { kind: 'select'; ref: number; value: string }
  | { kind: 'press_key'; key: string; ref?: number }
  | { kind: 'scroll'; direction: 'up' | 'down'; amount?: number; ref?: number }
  | { kind: 'hover'; ref: number }
  | { kind: 'wait_for'; text?: string; selector?: string; timeoutMs?: number }
  | { kind: 'get_text'; ref?: number };

export type OverlayCue =
  | { kind: 'engage' }
  | { kind: 'disengage' }
  | { kind: 'move_to'; x: number; y: number }
  | { kind: 'highlight'; ref: number }
  | { kind: 'ripple'; x: number; y: number }
  | { kind: 'status'; text: string; /** true while an agent run is active (enables Stop) */ active?: boolean };