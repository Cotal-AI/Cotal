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

export function restoreWidening(
  widening: Map<string, Record<string, unknown>>,
  choices: readonly { id: string; fields: Record<string, unknown> }[],
  prior: readonly (readonly [string, Record<string, unknown> | undefined])[],
): void {
  for (const [i, choice] of choices.entries()) {
    if (widening.get(choice.id) !== choice.fields) continue;
    const value = prior[i]![1];
    value === undefined ? widening.delete(choice.id) : widening.set(choice.id, value);
  }
}
