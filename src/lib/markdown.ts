/**
 * Safe markdown rendering for assistant output.
 *
 * Security model (DESIGN §6 — page/model output is untrusted):
 * - `html: false`: any HTML in the model's output (e.g. <script>, <img onerror>,
 *   <iframe>) is escaped and shown as literal text, never parsed as markup.
 * - Link protocols: markdown-it's default validateLink blocks javascript:/etc.;
 *   we additionally force target=_blank + rel="noopener noreferrer" on every
 *   link so a hostile link cannot reach our window.
 * - No linkify of bare URLs beyond markdown-it's built-in (same validation).
 *
 * The rendered HTML is injected with Svelte's {@html} in the side panel — the
 * sanitization above is what makes that safe.
 */
import MarkdownIt from 'markdown-it';

/**
 * Explicit protocol allowlist. markdown-it's built-in validateLink is not
 * sufficient on its own (javascript: hrefs were observed to survive), so we
 * reject script/data/vbscript URLs outright; markdown-it then renders such a
 * link as plain text instead of an <a href>.
 */
function validateLink(href: string): boolean {
  const h = href.trim().toLowerCase();
  if (/^(javascript|vbscript|data|file):/i.test(h)) return false;
  return true;
}

const md = new MarkdownIt({
  html: false, // never render HTML from model output
  linkify: true, // bare URLs become links (protocol-validated by markdown-it)
  breaks: true, // chat-style single newlines → <br>
  typographer: false,
});

// markdown-it validates links via an overridable method rather than an
// Options field; @types/markdown-it doesn't expose it, hence the narrow cast.
(md as unknown as { validateLink?: (href: string) => boolean }).validateLink =
  validateLink;

// Force safe target/rel on every generated link.
const defaultLinkOpen =
  md.renderer.rules.link_open ??
  ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
  const token = tokens[idx];
  if (token) {
    token.attrSet('target', '_blank');
    token.attrSet('rel', 'noopener noreferrer');
  }
  return defaultLinkOpen(tokens, idx, options, env, self);
};

export function renderMarkdown(text: string): string {
  return md.render(text ?? '');
}