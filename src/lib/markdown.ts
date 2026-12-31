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

const md = new MarkdownIt({
  html: false, // never render HTML from model output
  linkify: true, // bare URLs become links (protocol-validated by markdown-it)
  breaks: true, // chat-style single newlines → <br>
  typographer: false,
});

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