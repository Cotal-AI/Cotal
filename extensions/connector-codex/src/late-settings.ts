import { AppServerRpcError } from "./app-server-contract.js";

export class LateReplies {
  private readonly callbacks = new Map<number, (error: AppServerRpcError | undefined) => void>();

  clear(): void { this.callbacks.clear(); }
  hold(id: number, callback: ((error: AppServerRpcError | undefined) => void) | undefined): void { if (callback) this.callbacks.set(id, callback); }
  settle(id: number, error: AppServerRpcError | undefined): boolean {
    const callback = this.callbacks.get(id);
    if (!callback) return false;
    this.callbacks.delete(id);
    callback(error);
    return true;
  }
}
