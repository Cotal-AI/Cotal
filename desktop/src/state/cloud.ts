import { codeOf } from "../lib/bridge";
import { within } from "../lib/pause";
import { COTAL_CLOUD_IDP, holdsSignIn, requireResult, type Frame } from "../model";
import { accountsOf, accountsUnread } from "../space-rows";
import type { Context } from "./context";
import type { Service } from "./service";

export const CLOUD_KEY = "cloud";
const LOOK_MS = 5_000;

/** Cotal Cloud's pages in a window of the app, signed in with the sign-in that this computer holds. The app makes that window, and it is gone
 *  once it is closed. Every other server's pages open in the browser. */
export class Cloud {
  /** Whose sign-in the window was opened with, as long as this page didn't have it closed. */
  private opened: string | undefined;
  private closing: Promise<unknown> | undefined;
  private url = new URL("/machines", COTAL_CLOUD_IDP).href;
  constructor(private readonly app: Context, private readonly service: Service, private readonly browse: (url: string) => void) {
    service.subscribe(() => this.follow());
  }

  private account(): string | undefined {
    const account = accountsOf(this.service.get().status).find(item => item.idpUrl === COTAL_CLOUD_IDP && holdsSignIn(item));
    return account && (account.sub ?? "");
  }

  takes(url: string): boolean { return new URL(url).origin === new URL(COTAL_CLOUD_IDP).origin && this.account() !== undefined; }

  async open(url: string): Promise<void> {
    let account: string | undefined;
    this.url = url;
    const opened = await this.app.operations.run(CLOUD_KEY, { label: "Opening Cotal Cloud…", failure: "Cotal Cloud couldn't be opened here", again: () => void this.open(url) }, async ({ signal }) => {
      try {
        // While somebody signs in or out, the app only waits for the end of that and opens nothing. Whose sign-in is here then is read before it
        // is asked again, so that this page knows whose window it is.
        for (let there = false; !there;) {
          account = this.account();
          there = (await this.app.bridge.command("open_cloud", { url }, signal)).opened === true;
          if (!there) { await within(LOOK_MS, this.service.read({ signal })); await this.closing; }
        }
      }
      catch (error) {
        if (codeOf(error) !== "CLOUD_VIEW_NOT_PRIVATE") throw error;
        this.browse(url);
        this.app.tell("Cotal opened the dashboard in your browser, because it couldn't confirm that its own window forgets your sign-in when it closes.");
        return false;
      }
      return true;
    });
    if (!opened) return;
    this.opened = account;
    this.follow();
  }

  /** The way on that always works. */
  elsewhere(): void { this.app.operations.dismiss(CLOUD_KEY); this.browse(this.url); }

  /** The app closed the window by itself, and says why. */
  closed(said: Frame): void {
    this.opened = undefined;
    const url = this.url;
    void this.app.operations.run(CLOUD_KEY, { label: "Opening Cotal Cloud…", failure: "Cotal Cloud was closed", again: () => void this.open(url) }, async () => requireResult(said));
  }

  /** Nobody is signed in to Cotal Cloud here any more, or somebody else is. That is known only from a service that could read the accounts. */
  private follow(): void {
    const { phase, status } = this.service.get();
    if (this.opened === undefined || phase !== "ready" || accountsUnread(status) || this.account() === this.opened) return;
    this.opened = undefined;
    this.closing = this.app.native.invoke("close_cloud").catch(() => undefined);
  }
}
