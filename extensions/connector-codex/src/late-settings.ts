export class LateReplies {
  private readonly callbacks = new Map<number, (error: boolean) => void>();

  clear(): void { this.callbacks.clear(); }
  hold(id: number, callback: ((error: boolean) => void) | undefined): void { if (callback) this.callbacks.set(id, callback); }
  settle(id: number, error: boolean): boolean {
    const callback = this.callbacks.get(id);
    if (!callback) return false;
    this.callbacks.delete(id);
    callback(error);
    return true;
  }
}
