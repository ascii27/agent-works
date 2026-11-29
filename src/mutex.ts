/** Per-key async mutex: operations on the same key run one at a time. */
export class KeyedMutex {
  private tails = new Map<string, Promise<unknown>>();
  private held = new Set<string>();

  isHeld(key: string): boolean {
    return this.held.has(key);
  }

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((r) => (release = r));
    const tail = prev.then(() => next);
    this.tails.set(key, tail);
    await prev.catch(() => {});
    this.held.add(key);
    try {
      return await fn();
    } finally {
      this.held.delete(key);
      release();
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }
}
