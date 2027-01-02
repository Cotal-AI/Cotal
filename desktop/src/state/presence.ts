import { Store } from "../lib/store";
import { codeOf } from "../lib/bridge";
import { moveFailure } from "../model";
import type { Context } from "./context";

export interface PresenceState {
  readonly loginEnabled: boolean;
  readonly loginError?: string;
  readonly relocationOffer: boolean;
  readonly pinOffer: boolean;
  readonly pinMessage: string;
  readonly loaded: boolean;
  /** An update row started the last move, so that row says how it goes. */
  readonly forUpdate: boolean;
}

/** How the app sits on this computer: opening at sign-in, the taskbar, and the folder it runs from. */
export class Presence extends Store<PresenceState> {
  private told = false;
  /** The last move's refusal, so a second one in a row gets its own way on. */
  private lastMove: string | undefined;
  /** Every read gets a number. A slower one that was asked for earlier doesn't take back what a later one said. */
  private asked = 0;
  private answered = 0;
  /** For each offer, the first read that knows what became of it since the person answered it. */
  private readonly decided = { pin: 0, relocation: 0 };
  /** Looks for an update again, for a move that turned out not to be needed for one. */
  recheck: () => void = () => {};
  constructor(private readonly app: Context) { super({ loginEnabled: false, relocationOffer: false, pinOffer: false, pinMessage: "", loaded: false, forUpdate: false }); }

  async read(): Promise<void> {
    const mine = ++this.asked;
    const { preferenceNotice, loginError, ...now } = await this.app.native.invoke<PresenceState & { preferenceNotice?: string }>("desktop_presence");
    if (mine > this.answered) {
      this.answered = mine;
      const { pinOffer, relocationOffer } = this.get();
      this.set({ ...now, loginError, loaded: true, ...(mine < this.decided.pin ? { pinOffer } : {}), ...(mine < this.decided.relocation ? { relocationOffer } : {}) });
    }
    if (preferenceNotice && !this.told) { this.told = true; this.app.tell(preferenceNotice, true); }
  }

  setLogin(enabled: boolean): Promise<void> {
    return this.app.operations.run("autostart", { label: "Saving…", failure: "This wasn't saved", way: "leave" }, async () => {
      try { await this.app.native.invoke("set_login_preference", { enabled }); }
      finally { await this.read(); }
    });
  }

  /** Windows asks once. After a no, or when it can't ask any more, there is nothing left to press. Where it never asked, for example because
   *  another window was in front, the offer stays. */
  pin(): Promise<void> {
    return this.app.operations.run("pin", { label: "Waiting for Windows…", failure: "Windows did not pin Cotal", way: "leave" }, async () => {
      const pinMessage = await this.app.native.invoke<boolean>("pin_to_taskbar").then(pinned => pinned ? "Cotal is pinned to your taskbar." : "Windows did not pin Cotal. Your connection is unchanged.", String);
      await this.read().catch(() => this.set({ pinOffer: false }));
      this.set({ pinMessage });
    });
  }

  async dismiss(offer: "relocation" | "pin"): Promise<void> {
    this.set(offer === "pin" ? { pinOffer: false } : { relocationOffer: false });
    this.decided[offer] = Infinity;
    await this.app.native.invoke("dismiss_presence_offer", { offer }).catch(error => this.app.tell(String(error), true));
    this.decided[offer] = this.asked + 1;
  }

  /** Move this copy to Applications. The app reopens from there. */
  move(purpose: { forUpdate?: true; forSetup?: string } = {}): Promise<void> {
    if (this.app.operations.busy("move")) return Promise.resolve();
    this.set({ forUpdate: purpose.forUpdate === true });
    return this.app.operations.run("move", { label: "Moving Cotal to Applications…", failure: "Cotal wasn't moved", way: "leave", again: error => {
      if (codeOf(error) !== "MOVE_NOT_NEEDED") return void this.move(purpose);
      // Moving it again wouldn't do anything either. What was found out about the update before may be out of date.
      this.app.operations.dismiss("move");
      if (purpose.forUpdate) this.recheck(); else void this.read().catch(() => undefined);
    } }, () => this.moving("move_to_applications", purpose));
  }

  /** `forUpdate` keeps the outcome on the row that asked for the move this follows. */
  openInstalled(purpose: { forUpdate?: true } = {}): Promise<void> {
    if (this.app.operations.busy("move")) return Promise.resolve();
    this.set({ forUpdate: purpose.forUpdate === true });
    return this.app.operations.run("move", { label: "Opening Cotal from Applications…", failure: "Cotal wasn't opened", way: "leave", again: error => {
      // There is no copy to open, so this one is moved there.
      void (codeOf(error) === "MOVE_INSTALLED_MISSING" ? this.move(purpose) : this.openInstalled(purpose));
    } }, () => this.moving("open_installed_app", {}));
  }

  private async moving(command: string, args: Record<string, unknown>): Promise<void> {
    try { await this.app.native.invoke(command, args); this.lastMove = undefined; }
    catch (error) {
      const failure = moveFailure(error, this.lastMove);
      this.lastMove = /^([A-Z_]+):/.exec(error instanceof Error ? error.message : String(error))?.[1];
      throw failure;
    }
  }
}
