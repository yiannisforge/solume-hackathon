/**
 * Progressive loading of the Markets list (20 at a time): the pure batch bookkeeping and the
 * end-of-list control in each of its states.
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { LoadMore } from '../src/frontend/components/LoadMore';
import { BATCH, dedupe, excludedBefore, hasMore, lastBatch, loadedCount, type BatchSummary, type Summaries } from '../src/frontend/lib/paging';

const batch = (offset: number, mints: string[], total: number, status: BatchSummary['status'] = 'ok'): BatchSummary => ({
  offset,
  total,
  mints,
  status,
  error: null,
  refreshing: false,
  stats: null,
  reload: () => undefined,
});
const names = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `mint-${from + i}`);

describe('Progressive loading (20 per batch)', () => {
  it('a batch is 20; the first batch is offset 0, the next ones 20, 40, …', () => {
    expect(BATCH).toBe(20);
    const s: Summaries = { 0: batch(0, names(20), 111), 20: batch(20, names(20, 20), 111) };
    expect(lastBatch(s, 2)?.offset).toBe(20);
    expect(lastBatch(s, 3)).toBeUndefined(); // the third batch has not reported yet
  });

  it('hasMore: only after the last batch answered, while assets remain; never on an empty or failed batch', () => {
    expect(hasMore(batch(0, names(20), 111))).toBe(true);
    expect(hasMore(batch(100, names(11, 100), 111))).toBe(false); // 100 + 11 = 111: all loaded
    expect(hasMore(batch(0, names(20), 20))).toBe(false);
    expect(hasMore(batch(0, [], 111))).toBe(false); // an empty page ends the list (no infinite requests)
    expect(hasMore(batch(20, names(20, 20), 111, 'loading'))).toBe(false);
    expect(hasMore(batch(20, names(20, 20), 111, 'error'))).toBe(false);
    expect(hasMore(undefined)).toBe(false);
  });

  it('no duplicate assets: a mint an earlier batch showed is excluded from a later one (the universe can shift between requests)', () => {
    const s: Summaries = { 0: batch(0, names(20), 41), 20: batch(20, [...names(2, 19), ...names(18, 21)], 41) };
    const exclude = excludedBefore(s, 20);
    expect(exclude.size).toBe(20);
    expect(exclude.has('mint-19')).toBe(true);
    const items = dedupe(s[20]!.mints.map((mint) => ({ mint })), exclude);
    expect(items.map((x) => x.mint)).not.toContain('mint-19');
    expect(items).toHaveLength(19);
    expect(dedupe([{ mint: 'a' }, { mint: 'a' }, { mint: 'b' }], new Set())).toHaveLength(2);
    expect(excludedBefore(s, 0).size).toBe(0);
    expect(loadedCount(s)).toBe(39);
  });

  it('end-of-list control: Load next N (keyboard-reachable button), loading status, retry on error, "All N assets loaded", nothing for one page', () => {
    const html = (p: Partial<Parameters<typeof LoadMore>[0]>) =>
      renderToStaticMarkup(createElement(LoadMore, { loaded: 20, total: 111, canLoad: true, loading: false, error: null, onLoad: () => undefined, onRetry: () => undefined, ...p }));
    const more = html({});
    expect(more).toContain('<button type="button" class="link-button load-next">Load next 20</button>');
    expect(more).toContain('20 of 111 loaded');
    expect(html({ loaded: 100, canLoad: true })).toContain('Load next 11');
    const loading = html({ canLoad: false, loading: true });
    expect(loading).toContain('role="status"');
    expect(loading).toContain('aria-live="polite"');
    expect(loading).toContain('Loading the next 20 assets…');
    const failed = html({ canLoad: false, error: 'Request failed (503)' });
    expect(failed).toContain('role="alert"');
    expect(failed).toContain('Couldn’t load the next 20 assets: Request failed (503)');
    expect(failed).toContain('>Retry</button>');
    expect(html({ loaded: 111, canLoad: false })).toContain('All 111 assets loaded');
    expect(html({ loaded: 15, total: 15, canLoad: false })).toBe(''); // a single page needs no end-of-list line
    expect(more).not.toMatch(/Prev|Next →/);
  });
});
