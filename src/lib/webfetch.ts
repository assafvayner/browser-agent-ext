/**
 * Pure helpers for the webfetch document store (extracted from the background
 * tool host so they are unit-testable). The fetch/extract plumbing itself
 * stays in background.ts (it needs chrome APIs + wxt macros).
 */

export interface StoredDoc {
  fetchId: string;
  url: string;
  title: string;
  totalChars: number;
  text: string;
  fetchedAt: number;
}

export const MAX_FETCH_DOCS = 10;
/** Cumulative cap across all stored docs (~8MB of chars; chrome.storage.local
 *  quota is 10MB by default — we also request unlimitedStorage, but keep a
 *  sane bound so a runaway fetch loop can't eat the disk). */
export const MAX_FETCH_TOTAL_CHARS = 8_000_000;

/** Sequential paging over a stored document (L3 fix: offset clamped). */
export function pageText(
  text: string,
  offsetRaw: unknown,
  limitRaw: unknown,
): { offset: number; returnedChars: number; totalChars: number; text: string; hasMore: boolean } {
  const offset = Math.max(0, Math.floor(Number(offsetRaw) || 0));
  const limit = Math.min(Math.max(1, Number(limitRaw) || 4000), 20_000);
  return {
    offset,
    returnedChars: Math.max(0, Math.min(limit, text.length - offset)),
    totalChars: text.length,
    text: text.slice(offset, offset + limit),
    hasMore: offset + limit < text.length,
  };
}

/** Keyword search: up to maxExcerpts non-overlapping matches with context. */
export function searchExcerpts(
  text: string,
  query: string,
  maxExcerpts = 5,
  contextChars = 200,
): { matches: number; excerpts: string[]; truncated: boolean } {
  const q = query.toLowerCase();
  const hay = text.toLowerCase();
  const excerpts: string[] = [];
  let from = 0;
  while (excerpts.length < maxExcerpts) {
    const idx = hay.indexOf(q, from);
    if (idx === -1) break;
    excerpts.push(
      `[offset ${idx}] …${text.slice(Math.max(0, idx - 100), idx + q.length + contextChars)}…`,
    );
    from = idx + q.length;
  }
  const totalMatches = hay.split(q).length - 1;
  return { matches: excerpts.length, excerpts, truncated: totalMatches > excerpts.length };
}

/**
 * Evict oldest docs until the store fits within (maxDocs, maxTotalChars).
 * Returns a NEW record (the input is not mutated); callers must use the
 * return value.
 */
export function evictDocs(
  docs: Record<string, StoredDoc>,
  maxDocs = MAX_FETCH_DOCS,
  maxTotalChars = MAX_FETCH_TOTAL_CHARS,
): Record<string, StoredDoc> {
  const entries = Object.values(docs).sort((a, b) => a.fetchedAt - b.fetchedAt);
  let total = entries.reduce((sum, d) => sum + (d.text?.length ?? 0), 0);

  while (entries.length > maxDocs || total > maxTotalChars) {
    const oldest = entries.shift();
    if (!oldest) break;
    total -= oldest.text?.length ?? 0;
  }
  const out: Record<string, StoredDoc> = {};
  for (const doc of entries) out[doc.fetchId] = doc;
  return out;
}