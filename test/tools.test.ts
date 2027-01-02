import { describe, expect, it } from 'vitest';
import { TOOL_SCHEMAS } from '@/lib/agent/tools';
import { CONFIRM_TOOLS, SCOPED_TOOLS, TABLESS_TOOLS } from '@/lib/policy';

describe('tool schemas (what the model sees)', () => {
  it('has unique function names', () => {
    const names = TOOL_SCHEMAS.map((t) => t.function.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it('every schema is well-formed: type, name, description, parameters', () => {
    for (const t of TOOL_SCHEMAS) {
      expect(t.type).toBe('function');
      expect(t.function.name).toMatch(/^[a-z_][a-z0-9_]*$/);
      expect(t.function.description.length).toBeGreaterThan(10);
      expect(t.function.parameters.type).toBe('object');
    }
  });

  it('every required field exists in properties (typo guard)', () => {
    for (const t of TOOL_SCHEMAS) {
      const props = (t.function.parameters.properties ?? {}) as Record<string, unknown>;
      const required = (t.function.parameters.required ?? []) as string[];
      for (const r of required) {
        expect(Object.keys(props), `${t.function.name}: required "${r}" missing from properties`).toContain(r);
      }
    }
  });

  it('classifies every tool the model can invoke (round-5 M1: gate chokepoint)', () => {
    // Every TOOL_SCHEMAS entry must belong to exactly the gate's vocabulary;
    // an unclassified page tool would silently skip the target-tab scoping.
    const names = TOOL_SCHEMAS.map((t) => t.function.name);
    const unclassified = names.filter(
      (n) => !SCOPED_TOOLS.has(n) && !TABLESS_TOOLS.has(n) && !CONFIRM_TOOLS.has(n),
    );
    expect(unclassified).toEqual([]);
  });

  it('covers the core toolset', () => {
    const names = new Set(TOOL_SCHEMAS.map((t) => t.function.name));
    for (const expected of [
      'list_tabs', 'open_tab', 'close_tab', 'navigate',
      'get_page_snapshot', 'get_text', 'click', 'type_text',
      'select_option', 'press_key', 'scroll', 'hover', 'wait_for',
      'webfetch', 'webfetch_read',
    ]) {
      expect(names.has(expected), expected).toBe(true);
    }
  });
});