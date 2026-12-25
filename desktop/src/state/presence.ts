import { Store } from "../lib/store";
import { DaemonRefusal, moveFailure } from "../model";
import type { Context } from "./context";

export interface PresenceState {
  readonly loginEnabled: boolean;
  readonly loginError?: string;
  readonly relocationOffer: boolean;
  readonly pinOffer: boolean;
  readonly pinMessage: string;
  readonly loaded: boolean;
}

/** How the app sits on this computer: opening at sign-in, the taskbar, and the folder it runs from. */
export class Presence extends Store<PresenceState> {
  private told = false;
  /** The last move's refusal, so a second one in a row gets its own way on. */
  private lastMove: string | undefined;
  constructor(private readonly app: Context) { super({ loginEnabled: false, relocationOffer: false, pinOffer: false, pinMessage: "", loaded: false }); }

  async read(): Promise<void> {
    const { preferenceNotice, loginError, ...now } = await this.app.native.invoke<PresenceState & { preferenceNotice?: string }>("desktop_presence");
    this.set({ ...now, loginError, loaded: true });
    if (preferenceNotice && !this.told) { this.told = true; this.app.tell(preferenceNotice, true); }
  }

  setLogin(enabled: boolean): Promise<void> {
    return this.app.operations.run("autostart", { label: "Saving…", failure: "This wasn't saved", way: "leave" }, async () => {
      try { await this.app.native.invoke("set_login_preference", { enabled }); }
      finally { await this.read(); }
    });
  }

  pin(): Promise<void> {
    return this.app.operations.run("pin", { label: "Waiting for Windows…", failure: "Windows did not pin Cotal", way: "leave" }, async () => {
      if (!await this.app.native.invoke<boolean>("pin_to_taskbar")) throw new DaemonRefusal("OPERATION_FAILED", "Your connection is unchanged.");
      this.set({ pinOffer: false });
    });
  }

  async dismiss(offer: "relocation" | "pin"): Promise<void> {
    this.set(offer === "pin" ? { pinOffer: false } : { relocationOffer: false });
    await this.app.native.invoke("dismiss_presence_offer", { offer }).catch(error => this.app.tell(String(error), true));
  }

  /** Move this copy to Applications. The app reopens from there. */
  move(purpose: { forUpdate?: true; forSetup?: string } = {}): Promise<void> {
    return this.app.operations.run("move", { label: "Moving Cotal to Applications…", failure: "Cotal wasn't moved", way: "leave" }, () => this.moving("move_to_applications", purpose));
  }

  openInstalled(): Promise<void> {
    return this.app.operations.run("move", { label: "Opening Cotal from Applications…", failure: "Cotal wasn't opened", way: "leave" }, () => this.moving("open_installed_app", {}));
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
