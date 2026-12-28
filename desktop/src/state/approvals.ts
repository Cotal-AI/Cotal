import { codeOf } from "../lib/bridge";
import type { Handle } from "../lib/operations";
import { pause } from "../lib/pause";
import { Store } from "../lib/store";
import { approvalUrl, canonicalProvider, DaemonRefusal, type Frame } from "../model";
import type { Context } from "./context";

/** The page a sign-in waits for the person on. */
export interface Approval { readonly url: string; readonly code?: string; readonly expiresAt?: number; readonly opened?: boolean }

export const expired = ({ expiresAt }: Approval, now = Date.now()): boolean => expiresAt !== undefined && expiresAt <= now;

/** How long a sign-in waits before it asks again whether the one before it is over. */
const TURN_MS = 5_000;

/** The approval pages that wait for the person now, one for each account. */
export class Approvals extends Store<{ readonly all: Readonly<Record<string, Approval>> }> {
  constructor(private readonly app: Context) { super({ all: {} }); }

  of(provider: string): Approval | undefined { return this.get().all[canonicalProvider(provider)]; }

  /** The background service hands over the page to approve this computer on. It opens by itself, once. Whoever asked ends it with what
   *  comes back, which leaves a page that another sign-in has put in its place alone. */
  ask(provider: string, prompt: Record<string, unknown>): () => void {
    const expiresAt = Date.parse(String(prompt.expiresAt ?? "")), url = approvalUrl(prompt.verificationUriComplete);
    this.put(provider, { url, ...(typeof prompt.userCode === "string" ? { code: prompt.userCode } : {}), ...(Number.isFinite(expiresAt) ? { expiresAt } : {}) });
    void this.open(provider);
    return () => {
      if (this.of(provider)?.url !== url) return;
      const { [canonicalProvider(provider)]: _, ...all } = this.get().all;
      this.set({ all });
    };
  }

  /** Sends a request that may wait for the person on such a page, and hands `show` what comes back. A page that Cotal can't open safely ends
   *  the request, and says so. */
  async during<T>(provider: string, { signal, update }: Handle, send: (signal: AbortSignal, show: (frame: Frame) => void) => Promise<T>): Promise<T> {
    const stop = new AbortController(), give = () => stop.abort(signal.reason);
    let end = () => {}, bad = false;
    signal.addEventListener("abort", give);
    try {
      signal.throwIfAborted();
      return await send(stop.signal, ({ event, prompt }) => {
        if (event !== "login-prompt" || !prompt) return;
        try { end = this.ask(provider, prompt); update({ line: "Waiting for your approval in the browser." }); }
        catch { bad = true; stop.abort(); }
      });
    } catch (error) { throw bad ? new DaemonRefusal("OPERATION_FAILED", "Cotal can't open the approval page safely, so it stopped. Ask the person who runs this Cotal host.") : error; }
    finally { signal.removeEventListener("abort", give); end(); }
  }

  async open(provider: string): Promise<void> {
    const approval = this.of(provider);
    if (!approval || expired(approval)) return;
    const opened = await this.app.native.invoke("open_browser", { url: approval.url }).then(() => true, () => false);
    if (this.of(provider)?.url === approval.url) this.put(provider, { ...approval, opened });
  }

  /** The background service takes one sign-in at a time. One that comes second waits for its turn on its own row, and then goes ahead. */
  async inTurn<T>({ signal, update }: Handle, work: () => Promise<T>): Promise<T> {
    for (;;) {
      try { return await work(); }
      catch (error) { if (signal.aborted || codeOf(error) !== "LOGIN_IN_PROGRESS") throw error; }
      update({ line: "Waiting for another sign-in to finish." });
      await this.turn(signal);
    }
  }

  /** Resolves when a sign-in of this window ends, or after a moment for one that runs elsewhere. */
  private async turn(signal: AbortSignal): Promise<void> {
    const waiting = () => Object.keys(this.get().all).length, before = waiting();
    let stop = () => {};
    const ended = new Promise<void>(resolve => { stop = this.subscribe(() => { if (waiting() < before) resolve(); }); });
    try { await Promise.race([pause(TURN_MS, signal), ended]); } finally { stop(); }
  }

  private put(provider: string, approval: Approval): void { this.set({ all: { ...this.get().all, [canonicalProvider(provider)]: approval } }); }
}
