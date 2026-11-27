/** A failed bind belongs to its listen caller. Shutdown only needs every bind to settle. */
export class PendingHttpBinds<T> {
  private readonly pending = new Set<Promise<T>>();

  track(bind: Promise<T>): Promise<T> {
    this.pending.add(bind);
    const settled = () => this.pending.delete(bind);
    void bind.then(settled, settled);
    return bind;
  }

  async settle(): Promise<void> { await Promise.allSettled(this.pending); }
}
