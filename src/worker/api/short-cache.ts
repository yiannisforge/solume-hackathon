/**
 * A small in-memory cache for one Worker isolate: values kept for a few seconds, identical loads in flight shared.
 *
 * For what a request reads from D1 that changes only when a background job writes (which assets match a filter, an
 * asset's pool rows): every poll of the asset list would otherwise repeat those reads, each a round trip to the
 * database's region. Live values never go through it: prices, volumes, LP Scores and Market Intelligence come from
 * the live service on every request.
 *
 * Bounded twice, so request-controlled keys (a search string, a filter combination) cannot grow it:
 *   - at most `max` keys;
 *   - with `weigh`, at most `maxWeight` in total (rows held): a value heavier than that is answered but not kept.
 * The oldest entries are dropped first, expired ones whenever something is added. A failed load is not kept.
 */
export class ShortCache<T> {
  private readonly held = new Map<string, { at: number; value: Promise<T>; weight: number }>();
  private weight = 0;

  constructor(
    private readonly ttlMs: number,
    private readonly max: number,
    private readonly size?: { weigh: (value: T) => number; maxWeight: number },
  ) {}

  get(key: string, now: number, load: () => Promise<T>): Promise<T> {
    const hit = this.held.get(key);
    if (hit && now - hit.at < this.ttlMs) return hit.value;
    const value = load();
    this.put(key, now, value, 0);
    value.then(
      (v) => this.weighed(key, value, v),
      () => {
        if (this.held.get(key)?.value === value) this.drop(key);
      },
    );
    return value;
  }

  /** Hold a value already at hand (replacing what is held). */
  set(key: string, now: number, value: T): void {
    const promise = Promise.resolve(value);
    this.put(key, now, promise, 0);
    this.weighed(key, promise, value);
  }

  peek(key: string, now: number): Promise<T> | undefined {
    const hit = this.held.get(key);
    return hit && now - hit.at < this.ttlMs ? hit.value : undefined;
  }

  clear(): void {
    this.held.clear();
    this.weight = 0;
  }

  /** Keys and total weight held (diagnostics and tests). */
  stats(): { keys: number; weight: number } {
    return { keys: this.held.size, weight: this.weight };
  }

  private put(key: string, now: number, value: Promise<T>, weight: number): void {
    this.drop(key);
    for (const [k, e] of this.held) if (now - e.at >= this.ttlMs) this.drop(k);
    this.held.set(key, { at: now, value, weight });
    this.weight += weight;
    this.trim();
  }

  /** The value is known: count its weight, and let go of what no longer fits (itself, when it alone is too heavy). */
  private weighed(key: string, promise: Promise<T>, value: T): void {
    const e = this.held.get(key);
    if (!this.size || !e || e.value !== promise) return;
    const w = Math.max(0, this.size.weigh(value));
    if (w > this.size.maxWeight) return this.drop(key);
    this.weight += w - e.weight;
    e.weight = w;
    this.trim();
  }

  private trim(): void {
    while (this.held.size > this.max || (this.size && this.weight > this.size.maxWeight)) {
      const oldest = this.held.keys().next().value;
      if (oldest === undefined) break;
      this.drop(oldest);
    }
  }

  private drop(key: string): void {
    const e = this.held.get(key);
    if (!e) return;
    this.weight -= e.weight;
    this.held.delete(key);
  }
}
