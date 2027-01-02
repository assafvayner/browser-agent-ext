import { describe, expect, it } from 'vitest';
import { check, isDeniedUrl, isHttpUrl, type GateContext } from '@/lib/policy';
import { DEFAULT_SETTINGS, type AppSettings } from '@/shared/types';

function ctx(overrides: Partial<GateContext> = {}): GateContext {
  return {
    settings: structuredClone(DEFAULT_SETTINGS),
    toolName: 'click',
    args: {},
    ...overrides,
  };
}

function settingsWith(overrides: Partial<AppSettings> = {}): AppSettings {
  return { ...structuredClone(DEFAULT_SETTINGS), ...overrides };
}

describe('policy: denylist (always on)', () => {
  it('denies actions whose current tab url is denied', () => {
    const r = check(ctx({ url: 'chrome://settings', toolName: 'click' }));
    expect(r.allow).toBe(false);
  });

  it('denies navigate to denied urls', () => {
    const r = check(ctx({ toolName: 'navigate', args: { url: 'chrome://extensions' }, targetTabId: 1 }));
    expect(r.allow).toBe(false);
  });

  it('denies webfetch to denied urls (round-5 M1 regression: was previously unguarded)', () => {
    const r = check(ctx({ toolName: 'webfetch', args: { url: 'https://chromewebstore.google.com/detail/x' } }));
    expect(r.allow).toBe(false);
    if (r.allow === false) expect(r.code).toBe('ERR_DENIED_DOMAIN');
  });

  it('denies open_tab to denied urls (H2 regression: was previously unguarded)', () => {
    const r = check(ctx({ toolName: 'open_tab', args: { url: 'chromewebstore.google.com/detail/x' } }));
    expect(r.allow).toBe(false);
  });

  it('denies open_tab to non-http(s) urls (file:, chrome-extension:, …)', () => {
    for (const url of ['file:///etc/passwd', 'chrome-extension://abc/x.html', 'javascript:alert(1)']) {
      const r = check(ctx({ toolName: 'open_tab', args: { url } }));
      expect(r.allow, url).toBe(false);
    }
  });

  it('allows open_tab to normal http(s) urls', () => {
    expect(check(ctx({ toolName: 'open_tab', args: { url: 'https://example.com' } })).allow).toBe(true);
  });

  it('isDeniedUrl fails closed on substring mentions (pinned behavior)', () => {
    expect(isDeniedUrl('https://example.com/?next=chromewebstore.google.com')).toBe(true);
    expect(isDeniedUrl('https://example.com')).toBe(false);
    expect(isHttpUrl('https://x')).toBe(true);
    expect(isHttpUrl('ftp://x')).toBe(false);
  });
});

describe('policy: confirm tools', () => {
  it('execute_script requires confirmation outside danger mode', () => {
    const r = check(ctx({ toolName: 'execute_script', args: { code: '1' }, targetTabId: 1 }));
    expect(r.allow).toBe('confirm');
  });

  it('execute_script is allowed in danger mode', () => {
    const r = check(ctx({ settings: settingsWith({ dangerMode: true }), toolName: 'execute_script', targetTabId: 1 }));
    expect(r.allow).toBe(true);
  });
});

describe('policy: close_tab ownership (H1 regression)', () => {
  it('confirms when the CLOSING tab is not agent-owned, even if the target tab is', () => {
    // The bug: gate used targetTabId ownership. Target owned, closing tab not.
    const r = check(
      ctx({
        toolName: 'close_tab',
        args: { tabId: 42 },
        targetTabId: 7,
        agentOwnedTab: true,
        actionTabId: 42,
        actionTabOwned: false,
      }),
    );
    expect(r.allow).toBe('confirm');
  });

  it('allows closing an agent-owned tab without confirmation', () => {
    const r = check(
      ctx({ toolName: 'close_tab', args: { tabId: 42 }, actionTabId: 42, actionTabOwned: true }),
    );
    expect(r.allow).toBe(true);
  });

  it('closing a non-owned tab is allowed (no confirm) in danger mode', () => {
    const r = check(
      ctx({ settings: settingsWith({ dangerMode: true }), toolName: 'close_tab', args: { tabId: 42 }, actionTabOwned: false }),
    );
    expect(r.allow).toBe(true);
  });
});

describe('policy: target-tab scoping', () => {
  const pageTools = [
    'get_page_snapshot', 'click', 'type_text', 'scroll', 'wait_for', 'get_text',
    'select_option', 'hover', 'fill_and_submit', // round-5 M1: fill_and_submit was unscoped
  ];

  it('denies page tools when no target tab is designated', () => {
    for (const toolName of pageTools) {
      const r = check(ctx({ toolName }));
      expect(r.allow, toolName).toBe(false);
      // Feedback #1: structured, actionable denials.
      if (r.allow === false) {
        expect(r.code, toolName).toBe('ERR_NO_TARGET');
        expect(r.userAction).toContain('Use this tab');
      }
    }
  });

  it('denies undesignated tabs with ERR_TAB_NOT_DESIGNATED + user action', () => {
    const r = check(ctx({ toolName: 'click', targetTabId: 99 }));
    expect(r.allow).toBe(false);
    if (r.allow === false) {
      expect(r.code).toBe('ERR_TAB_NOT_DESIGNATED');
      expect(r.userAction).toContain('Use this tab');
    }
  });

  it('denylist denials carry ERR_DENIED_DOMAIN', () => {
    const r = check(ctx({ toolName: 'navigate', args: { url: 'chrome://x' } }));
    expect(r.allow).toBe(false);
    if (r.allow === false) expect(r.code).toBe('ERR_DENIED_DOMAIN');
  });

  it('denies page tools on tabs that are neither designated nor agent-owned', () => {
    const r = check(ctx({ toolName: 'click', targetTabId: 99 }));
    expect(r.allow).toBe(false);
  });

  it('allows page tools on a designated tab', () => {
    const r = check(ctx({ settings: settingsWith({ targetTabIds: [7] }), toolName: 'click', targetTabId: 7 }));
    expect(r.allow).toBe(true);
  });

  it('allows page tools on an agent-owned tab even if not in targetTabIds', () => {
    const r = check(ctx({ toolName: 'click', targetTabId: 7, agentOwnedTab: true }));
    expect(r.allow).toBe(true);
  });

  it('navigate is scoped too (M1 regression: previously accepted arbitrary args.tabId)', () => {
    expect(check(ctx({ toolName: 'navigate', args: { url: 'https://x.com' } })).allow).toBe(false);
    const denied = check(ctx({ settings: settingsWith({ targetTabIds: [7] }), toolName: 'navigate', args: { url: 'https://x.com' }, targetTabId: 99 }));
    expect(denied.allow).toBe(false);
    const ok = check(ctx({ settings: settingsWith({ targetTabIds: [7] }), toolName: 'navigate', args: { url: 'https://x.com' }, targetTabId: 7 }));
    expect(ok.allow).toBe(true);
  });

  it('tab-less tools (webfetch, list_tabs, open_tab) do not require a target tab', () => {
    for (const toolName of ['webfetch', 'list_tabs', 'open_tab', 'webfetch_read']) {
      const r = check(ctx({ toolName, args: { url: 'https://example.com' } }));
      expect(r.allow, toolName).toBe(true);
    }
  });
});