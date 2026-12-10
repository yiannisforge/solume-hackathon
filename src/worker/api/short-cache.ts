/**
 * A small in-memory cache for one Worker isolate: values kept for a few seconds, identical loads in flight shared.
 *
 * For what a request reads from D1 that changes only when a background job writes (which assets match a filter, an
 * asset's pool rows): every poll of the asset list would otherwise repeat those reads, each a round trip to the
 * database's region. Live values never go through it: prices, volumes, LP Scores and Market Intelligence come from
 * the live service on every request.
 *
 * Bounded: at most `max` keys (the oldest are dropped), so request-controlled keys (a search string) cannot grow it.
 * A failed load is not kept.
 */
export class ShortCache<T> {
  private readonly held = new Map<string, { at: number; value: Promise<T> }>();

  constructor(
    private readonly ttlMs: number,
    private readonly max: number,
  ) {}

  get(key: string, now: number, load: () => Promise<T>): Promise<T> {
    const hit = this.held.get(key);
    if (hit && now - hit.at < this.ttlMs) return hit.value;
    const value = load();
    this.held.delete(key);
    this.held.set(key, { at: now, value });
    value.catch(() => {
      if (this.held.get(key)?.value === value) this.held.delete(key);
    });
    while (this.held.size > this.max) this.held.delete(this.held.keys().next().value!);
    return value;
  }

  /** Hold a value already at hand (replacing what is held). */
  set(key: string, now: number, value: T): void {
    this.held.delete(key);
    this.held.set(key, { at: now, value: Promise.resolve(value) });
    while (this.held.size > this.max) this.held.delete(this.held.keys().next().value!);
  }

  peek(key: string, now: number): Promise<T> | undefined {
    const hit = this.held.get(key);
    return hit && now - hit.at < this.ttlMs ? hit.value : undefined;
  }

  clear(): void {
    this.held.clear();
  }
}
