import { Store } from "../lib/store";
import { approvalUrl, canonicalProvider } from "../model";
import type { Context } from "./context";

/** The page a sign-in waits for the person on. */
export interface Approval { readonly url: string; readonly code?: string; readonly expiresAt?: number; readonly opened?: boolean }

/** The approval pages that wait for the person now, one for each sign-in that runs. */
export class Approvals extends Store<{ readonly all: Readonly<Record<string, Approval>> }> {
  constructor(private readonly app: Context) { super({ all: {} }); }

  of(provider: string): Approval | undefined { return this.get().all[canonicalProvider(provider)]; }

  /** The background service hands over the page to approve this computer on. It opens by itself, once. */
  ask(provider: string, prompt: Record<string, unknown>): void {
    const expiresAt = Date.parse(String(prompt.expiresAt ?? ""));
    this.put(provider, { url: approvalUrl(prompt.verificationUriComplete), ...(typeof prompt.userCode === "string" ? { code: prompt.userCode } : {}), ...(Number.isFinite(expiresAt) ? { expiresAt } : {}) });
    void this.open(provider);
  }

  async open(provider: string): Promise<void> {
    const approval = this.of(provider);
    if (!approval) return;
    const opened = await this.app.native.invoke("open_browser", { url: approval.url }).then(() => true, () => false);
    if (this.of(provider)?.url === approval.url) this.put(provider, { ...approval, opened });
  }

  end(provider: string): void {
    const { [canonicalProvider(provider)]: _, ...all } = this.get().all;
    this.set({ all });
  }

  private put(provider: string, approval: Approval): void { this.set({ all: { ...this.get().all, [canonicalProvider(provider)]: approval } }); }
}
