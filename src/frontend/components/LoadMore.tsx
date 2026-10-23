import { useEffect, useState } from 'react';
import { BATCH } from '../lib/paging';

interface Props {
  /** Assets rendered so far and the full filtered total. */
  loaded: number;
  total: number;
  /** The next batch can be requested now (the last one has answered and more remain). */
  canLoad: boolean;
  /** The next batch is being fetched. */
  loading: boolean;
  /** The last batch failed; keep what is shown and offer a retry. */
  error: string | null;
  onLoad: () => void;
  onRetry: () => void;
}

/**
 * The end of the loaded list: a "Load next 20" button that the page also presses by itself when
 * it scrolls into reach (IntersectionObserver), an understated loading line while the batch is in
 * flight, a compact retry when it fails, and "All N assets loaded" at the end. The button is the
 * accessible, keyboard-reachable path; automatic loading is a convenience on top of it.
 */
export function LoadMore({ loaded, total, canLoad, loading, error, onLoad, onRetry }: Props) {
  const [el, setEl] = useState<HTMLElement | null>(null);
  // Observe the sentinel while a next batch may be loaded; re-armed whenever that changes, so a batch
  // finishing with the sentinel still in reach loads the following one too.
  useEffect(() => {
    if (!el || !canLoad || typeof IntersectionObserver === 'undefined') return;
    const obs = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) onLoad();
      },
      { rootMargin: '600px 0px' },
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, [el, canLoad, onLoad]);

  if (error) {
    return (
      <div className="load-more is-error" ref={setEl} role="alert">
        <span>Couldn’t load the next {BATCH} assets: {error}</span>
        <button type="button" className="link-button" onClick={onRetry}>
          Retry
        </button>
      </div>
    );
  }
  if (loading) {
    return (
      <div className="load-more" ref={setEl} role="status" aria-live="polite">
        <span className="spinner" aria-hidden="true" />
        <span>Loading the next {BATCH} assets…</span>
      </div>
    );
  }
  if (canLoad) {
    return (
      <div className="load-more" ref={setEl}>
        <button type="button" className="link-button load-next" onClick={onLoad}>
          Load next {Math.min(BATCH, total - loaded)}
        </button>
        <span className="muted tabular">
          {loaded} of {total} loaded
        </span>
      </div>
    );
  }
  if (total > BATCH && loaded >= total) {
    return (
      <p className="load-more muted" role="status">
        All {total} assets loaded
      </p>
    );
  }
  return null;
}
