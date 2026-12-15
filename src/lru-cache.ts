/**
 * O(1) Doubly-ordered Map LRU Cache leveraging ES Map insertion-order invariants.
 */
export class LruCache<K, V> {
  private readonly capacity: number;
  private readonly map = new Map<K, V>();

  constructor(capacity: number) {
    this.capacity = Math.max(1, Math.floor(capacity));
  }

  public get(key: K): V | undefined {
    const val = this.map.get(key);
    if (val === undefined) {
      return undefined;
    }
    // Promote to most-recently-used tail
    this.map.delete(key);
    this.map.set(key, val);
    return val;
  }

  public set(key: K, value: V): void {
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.capacity) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey !== undefined) {
        this.map.delete(oldestKey);
      }
    }
    this.map.set(key, value);
  }

  public delete(key: K): boolean {
    return this.map.delete(key);
  }

  public clear(): void {
    this.map.clear();
  }

  public size(): number {
    return this.map.size;
  }
}
