import { describe, expect, it } from 'vitest';
import { renderMarkdown } from '@/lib/markdown';

describe('renderMarkdown: formatting', () => {
  it('renders basic markdown', () => {
    const html = renderMarkdown('**bold** and `code` and a [link](https://example.com)');
    expect(html).toContain('<strong>bold</strong>');
    expect(html).toContain('<code>code</code>');
    expect(html).toContain('href="https://example.com"');
  });

  it('renders lists and code fences', () => {
    const html = renderMarkdown('- one\n- two\n\n```sh\necho hi\n```');
    expect(html).toContain('<ul>');
    expect(html).toContain('<li>one</li>');
    expect(html).toContain('<pre>');
  });

  it('forces safe link attributes', () => {
    const html = renderMarkdown('[x](https://example.com)');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
  });
});

describe('renderMarkdown: security (untrusted model output)', () => {
  it('escapes raw HTML instead of rendering it', () => {
    const html = renderMarkdown('<script>alert(1)</script><img src=x onerror=alert(1)>');
    // No live markup elements; the source appears only as escaped text.
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;script&gt;');
  });

  it('neutralizes javascript: links (no <a href> is produced)', () => {
    // markdown-it renders a rejected link as literal markdown text — the word
    // "javascript" may appear as inert text; what must never happen is an
    // anchor with a javascript: href.
    const html = renderMarkdown('[click](javascript:alert(1))');
    expect(html).not.toContain('<a ');
    expect(html).not.toContain('href=');
  });

  it('does not allow inline event handler attributes through', () => {
    const html = renderMarkdown('<div onclick="steal()">x</div>');
    expect(html).not.toContain('<div');
    expect(html).toContain('&lt;div');
  });

  it('handles empty / undefined input', () => {
    expect(renderMarkdown('')).toBe('');
    expect(renderMarkdown(undefined as unknown as string)).toBe('');
  });
});