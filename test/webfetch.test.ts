import { describe, expect, it } from 'vitest';
import { evictDocs, pageText, searchExcerpts, type StoredDoc } from '@/lib/webfetch';

describe('pageText (webfetch_read paging)', () => {
  const text = 'x'.repeat(10_000);

  it('pages sequentially with hasMore', () => {
    const p1 = pageText(text, 0, 4000);
    expect(p1.text).toHaveLength(4000);
    expect(p1.hasMore).toBe(true);
    const p3 = pageText(text, 8000, 4000);
    expect(p3.text).toHaveLength(2000);
    expect(p3.hasMore).toBe(false);
  });

  it('clamps negative / NaN offsets to 0 (L3 fix)', () => {
    expect(pageText(text, -500, 100).offset).toBe(0);
    expect(pageText(text, 'abc', 100).offset).toBe(0);
    expect(pageText(text, undefined, undefined).offset).toBe(0);
  });

  it('caps limit at 20k and defaults to 4k', () => {
    const big = 'y'.repeat(30_000);
    expect(pageText(big, 0, 99_999).text).toHaveLength(20_000);
    expect(pageText(big, 0, undefined).text).toHaveLength(4000);
  });

  it('past-the-end offset returns empty, not wrapped text', () => {
    const p = pageText(text, 50_000, 100);
    expect(p.text).toBe('');
    expect(p.returnedChars).toBe(0);
    expect(p.hasMore).toBe(false);
  });
});

describe('searchExcerpts (webfetch_read keyword search)', () => {
  const text = 'alpha beta gamma '.repeat(20); // 20 matches

  it('returns at most maxExcerpts non-overlapping matches', () => {
    const r = searchExcerpts(text, 'alpha', 5);
    expect(r.excerpts).toHaveLength(5);
    expect(r.truncated).toBe(true);
  });

  it('reports truncated=false when all matches fit', () => {
    const r = searchExcerpts('one two one', 'one', 5);
    expect(r.excerpts).toHaveLength(2);
    expect(r.truncated).toBe(false);
  });

  it('returns nothing for absent queries', () => {
    const r = searchExcerpts(text, 'zzz-nope');
    expect(r.excerpts).toEqual([]);
    expect(r.truncated).toBe(false);
  });

  it('is case-insensitive', () => {
    const r = searchExcerpts('Hello World hello', 'hello');
    expect(r.excerpts).toHaveLength(2);
  });
});

describe('evictDocs (webfetch store bounds)', () => {
  const doc = (fetchId: string, fetchedAt: number, chars = 100): StoredDoc => ({
    fetchId,
    url: `https://x/${fetchId}`,
    title: '',
    totalChars: chars,
    text: 'x'.repeat(chars),
    fetchedAt,
  });

  it('keeps everything under both bounds', () => {
    const docs = { a: doc('a', 1), b: doc('b', 2) };
    expect(Object.keys(evictDocs(docs))).toEqual(['a', 'b']);
  });

  it('evicts oldest first when exceeding maxDocs', () => {
    const docs: Record<string, StoredDoc> = {};
    for (let i = 0; i < 12; i++) docs[`d${i}`] = doc(`d${i}`, i);
    const out = evictDocs(docs, 10);
    expect(Object.keys(out)).toEqual(['d2', 'd3', 'd4', 'd5', 'd6', 'd7', 'd8', 'd9', 'd10', 'd11']);
  });

  it('evicts by cumulative size even under the doc count bound (M3 fix)', () => {
    const docs: Record<string, StoredDoc> = {
      big1: doc('big1', 1, 5_000_000),
      big2: doc('big2', 2, 5_000_000),
      small: doc('small', 3, 1000),
    };
    const out = evictDocs(docs, 10, 8_000_000);
    // big1 evicted (oldest, pushes total to 5.001M ≤ 8M? no: 5M+5M=10M > 8M → evict big1)
    expect(out.big1).toBeUndefined();
    expect(out.big2).toBeDefined();
    expect(out.small).toBeDefined();
  });
});