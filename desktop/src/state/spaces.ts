import { codeOf, uncertain, unknownToService, type Answer } from "../lib/bridge";
import type { Handle } from "../lib/operations";
import { pause } from "../lib/pause";
import { Store } from "../lib/store";
import { accountSpace, APPS_FAILED, collisionNotice, COTAL_CLOUD_IDP, DaemonRefusal, everyAccountAnswered, holdsSignIn, hostOf, isAway, plain, sameProvider, takenSpaces, unreadLists, unreadNotice, type AccountSpace, type ComputerAccount, type TakenSpace } from "../model";
import { disconnectAgentsCopy, readDisconnectReview, reviewedDisconnect, type DisconnectReview } from "../removal";
import { accountsOf, accountsUnread, managerOf, matches, proves, spaceRows, targetOf, unhosted, type Attempt, type SpaceRow, type Status, type Target } from "../space-rows";
import { ADD_QUESTION, APP_RETRY_COPY, MOVE_QUESTION, REMOVAL_QUESTION, ROW_COPY, TAKEN_COPY } from "../surface-copy";
import type { Approvals } from "./approvals";
import type { Context } from "./context";
import type { Fixes } from "./fixes";
import { instanceOf, type Service } from "./service";

/** What the person is asked on a space's row before it changes. The yes counts for what the question showed and nothing else. */
export type SpaceQuestion =
  | { readonly kind: "add"; readonly text: string; readonly lead: string; readonly target: Target }
  | { readonly kind: "remove"; readonly text: string; readonly lead: string; readonly review: DisconnectReview; /** It follows a Cancel that came too late. */ readonly late: boolean }
  | { readonly kind: "move"; readonly text: string; readonly lead: string; readonly custody: NonNullable<SpaceRow["custody"]> };

export interface SpacesState {
  /** Every space of the accounts on this computer, from the lists saved here. */
  readonly catalog: readonly AccountSpace[];
  /** What every space was called that was ever on a list. One that is used here may no longer be on any. */
  readonly names: Readonly<Record<string, string>>;
  readonly loaded: boolean;
  /** The saved lists could not be read, so nobody knows yet whether there are any. */
  readonly unread?: boolean;
  /** Some of the saved entries could not be read, so there may be more spaces than these. */
  readonly partial?: boolean;
  /** How many times the accounts are being asked for their lists now. */
  readonly asking: number;
  /** What the last refresh could not do. */
  readonly notice: string;
  /** The spaces of the accounts that it left out because another space here has their name. */
  readonly taken: readonly TakenSpace[];
  readonly questions: Readonly<Record<string, SpaceQuestion>>;
  /** What adding a space left open, where the service's status doesn't say it. */
  readonly notes: Readonly<Record<string, string>>;
  /** The adds and removals whose end nobody saw. */
  readonly attempts: Readonly<Record<string, Attempt>>;
}

type Named = Pick<SpaceRow, "space" | "label">;
const START_SEEN_MS = 5_000;
/** How long a cancelled add gets to show up. */
const LATE_MS = 5_000;
/** How long it waits before it asks a space that gave no answer once more. The last one counts for every time after that. */
const ASK_AGAIN_MS = [2_000, 5_000, 10_000, 30_000];
const NO_ANSWER = "Your space doesn't answer yet. Cotal keeps trying.";
const ADDED_ANYWAY = "It was turned on before Cancel reached it. Turn it off if you don't want it on this computer.";
/** Whether a row has a button for what is wrong with it, which starting it again or looking again isn't. */
const helps = ({ fix }: SpaceRow): boolean => fix !== undefined && fix.action !== "start" && fix.action !== "check";
/** The row says by itself that its space is connected or goes on connecting, or why it can't and has the button for that. */
const speaks = (row: SpaceRow): boolean => row.joined || row.group === "using" && (row.word !== "Needs you" || helps(row));
/** The states of an agent host that setup names when it stopped waiting for the host to answer. */
const HOST_STATES = ["STARTING", "RESTARTING", "STOPPING", "STOPPED", "REFUSED"];
/** Setup words this refusal for a terminal. Its others say themselves what is wrong. */
const waitedForHost = (error: unknown): boolean => error instanceof DaemonRefusal && error.code === "LIFECYCLE_BLOCKED" && HOST_STATES.includes(error.native ?? "");
/** The service said that a cancelled add left nothing on: it wasn't sent yet, or it was taken back. */
const leftNothingOn = (error: unknown): boolean => error instanceof DaemonRefusal && error.detail?.turnedOn === false;
export const spaceKey = (space: string): string => `space:${space}`;
/** Two accounts can list a space of the same name. */
export const takenKey = ({ space, provider }: TakenSpace): string => `taken:${space} ${provider}`;
const nameOf = ({ idpUrl, sub }: ComputerAccount): string => JSON.stringify([idpUrl, sub]);
/** What a refresh of the accounts left open: whose lists it couldn't read, what is said where it failed as a whole, and which names are taken here. */
interface LeftOpen { readonly whose: readonly string[]; readonly whole?: string; readonly taken: string; readonly rows: readonly TakenSpace[] }
const NOTHING_OPEN: LeftOpen = { whose: [], taken: "", rows: [] };

/** The agent apps were set up once more, and still no agent can run. */
export class AppRetryFailed extends DaemonRefusal { constructor() { super("OPERATION_FAILED", APP_RETRY_COPY.stillFailed); } }

/** The person's spaces. Each row is changed by itself, so adding one never waits for another. */
export class Spaces extends Store<SpacesState> {
  private asked = 0;
  private taken = 0;
  private refreshed = 0;
  private followed = 0;
  /** The accounts were asked for their lists, by the window or by the person. */
  private begun = false;
  private leftOpen = NOTHING_OPEN;
  /** The run of the service that the last refresh failed under. */
  private failedUnder: string | undefined;
  /** How it stands with the list of each account that is signed in. A sign-out ends the record, so an answer to what was asked before that counts
   *  for nobody. `owed`: nobody has asked since the account's host was last away. `given`: it gave its list the last time. */
  private readonly lists = new Map<string, { owed: boolean; given: boolean }>();
  /** The space that was added here last, which is the one the dashboard opens with. */
  added: string | undefined;
  /** A space that was added is in use. */
  settled: (space: string) => void = () => {};

  constructor(private readonly app: Context, private readonly service: Service, private readonly approvals: Approvals, private readonly fixes: Fixes) {
    super({ catalog: [], names: {}, loaded: false, asking: 0, notice: "", taken: [], questions: {}, notes: {}, attempts: {} });
    service.subscribe(() => this.follow());
  }

  readonly label = (space: string): string => { const { catalog, names } = this.get(); return accountSpace(catalog.find(item => item.space === space), names[space] ?? space).label; };

  /** What it means that no space is listed. Only lists that were read in full, after every account gave its own, say that there is none. */
  empty(): "none" | "unread" | "reading" {
    const { loaded, unread, partial, asking } = this.get(), signedIn = this.signedIn(), ready = this.service.get().phase === "ready";
    // Once the service answers, every account is asked, and later each one that owes its list.
    const comes = ready ? !this.begun || signedIn.some(account => this.owes(account)) : !this.begun && !unread && !partial;
    if (asking || comes) return "reading";
    return loaded && !partial && signedIn.length && signedIn.every(account => this.list(account).given) ? "none" : "unread";
  }

  private signedIn(): ComputerAccount[] { return accountsOf(this.service.get().status).filter(holdsSignIn); }

  /** The sign-ins of this computer, where the service can say so now. */
  signIns(): string[] | undefined {
    const { phase, status } = this.service.get();
    return phase === "ready" && !accountsUnread(status) ? this.signedIn().map(({ idpUrl }) => idpUrl!) : undefined;
  }

  private list(account: ComputerAccount): { owed: boolean; given: boolean } {
    const name = nameOf(account), list = this.lists.get(name) ?? { owed: true, given: false };
    this.lists.set(name, list);
    return list;
  }

  /** Whether another run of the service answers since the last refresh failed. The failure says nothing about that one, so it is asked once. */
  private replaced(): boolean {
    const { phase, status } = this.service.get();
    if (this.failedUnder === undefined || phase !== "ready" || instanceOf(status) === this.failedUnder) return false;
    this.failedUnder = undefined;
    return true;
  }

  private owes(account: ComputerAccount): boolean { return !isAway(account) && this.list(account).owed; }

  /** What the page says about the refresh and what it could read on this computer. */
  private tell(): void {
    const here = this.signIns();
    // What it couldn't do for somebody who signed out is over for good.
    if (here) this.leftOpen = here.length ? { ...this.leftOpen, whose: this.leftOpen.whose.filter(one => !one || here.some(idp => plain(idp) === plain(one))), rows: this.leftOpen.rows.filter(row => here.some(idp => sameProvider(idp, row.provider))) } : NOTHING_OPEN;
    const { whose, whole, taken, rows } = this.leftOpen, before = this.get().taken;
    if (JSON.stringify(rows) !== JSON.stringify(before)) {
      this.set({ taken: rows });
      for (const row of before) if (!rows.some(one => takenKey(one) === takenKey(row))) this.app.operations.dismiss(takenKey(row));
    }
    const notice = [whose.length ? whole ?? unreadNotice(whose) : "", taken, this.get().partial ? ROW_COPY.spacesUnreadable : ""].filter(Boolean).join(" ");
    if (notice !== this.get().notice) this.set({ notice });
  }

  /** Whether the accounts have to be asked: for the first time, or because one owes its list. That is one that somebody signed in to in a
   *  terminal, or one whose host was away, which the service says. What runs for an account here goes first. */
  owed(): boolean {
    const busy = this.app.operations.running().map(({ key }) => key).filter(key => key.startsWith("account:")).map(key => key.slice("account:".length));
    return !this.begun || this.signedIn().some(account => this.owes(account) && !busy.some(provider => sameProvider(provider, account.idpUrl)));
  }

  /** Every space as it stands by this status, with what this window knows beside it. */
  rows(status: Status, now?: number): SpaceRow[] {
    const { catalog, names, loaded, partial, attempts } = this.get(), busy = Object.keys(this.app.operations.get().all).filter(key => key.startsWith("space:")).map(key => key.slice("space:".length));
    return spaceRows(status, catalog, { now, names, attempts, listed: loaded && !partial, busy });
  }

  /** Which space of whose sign-in this short name means now. */
  private target(row: Pick<SpaceRow, "space" | "provider">): Target { return targetOf(row, this.service.get().status, this.get().catalog); }

  /** Read the saved lists, or with `refresh` ask the accounts for them first. A failure is said on the page and changes nothing. */
  async load(refresh: boolean, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const n = ++this.asked, run = instanceOf(this.service.get().status), accounts = refresh ? this.signedIn() : [], whose = refresh ? this.signIns() : undefined, lists = accounts.map(account => Object.assign(this.list(account), { owed: isAway(account) }));
    const answered = (given: boolean) => { for (const list of lists) list.given = given; };
    if (refresh) {
      this.begun = true;
      this.set({ asking: this.get().asking + 1 });
    }
    try {
      const result = await this.app.bridge.request({ op: "spaces", refresh }, { signal });
      if (!Array.isArray(result.spaces)) throw new DaemonRefusal("OPERATION_FAILED", "The background service returned no space list.");
      // A plain read is as old as its question. A refresh saves its lists right before it answers, so it is as new as its answer.
      if (n < (refresh ? this.refreshed : this.taken)) return;
      if (refresh) this.refreshed = n;
      this.taken = refresh ? ++this.asked : n;
      const read = savedSpaces(result.spaces), partial = Number(result.unreadable) > 0, before = this.get();
      if (refresh) {
        answered(everyAccountAnswered(result));
        this.failedUnder = undefined;
        const unheard = unreadLists(result);
        // An account whose list couldn't be read says nothing about the names that were taken before.
        this.leftOpen = { whose: unheard, taken: collisionNotice(result), rows: [...takenSpaces(result), ...this.leftOpen.rows.filter(({ provider }) => unheard.some(one => sameProvider(one, provider)))] };
      }
      this.set({
        loaded: true,
        unread: false,
        partial,
        // A list with gaps takes nothing away that was known before.
        catalog: partial ? [...read, ...before.catalog.filter(({ space }) => !read.some(item => item.space === space))] : read,
        names: { ...before.names, ...Object.fromEntries(read.filter(({ label }) => label.trim()).map(({ space, label }) => [space, label])) },
      });
      this.tell();
      this.closeQuestions();
    } catch (error) {
      const unseen = uncertain(error);
      if (signal?.aborted && !unseen) throw error;
      // What a later question was answered with is newer.
      if (n < this.refreshed) return;
      if (refresh) this.refreshed = n;
      this.set({ unread: !this.get().loaded });
      if (!refresh) return;
      answered(false);
      this.leftOpen = { ...this.leftOpen, whose: whose?.length ? whose : [""], taken: "",
        whole: `${unseen ? "Cotal stopped waiting before the refresh ended." : "Your spaces couldn't be refreshed."} The list may be out of date.` };
      this.tell();
      if (!signal?.aborted) this.failedUnder = run;
      // It may have saved a newer list before it ended.
      if (unseen) await this.load(false);
      if (this.replaced()) await this.load(true, signal);
    } finally { if (refresh) this.set({ asking: this.get().asking - 1 }); }
  }

  /** Signing out of the account deleted its saved list. A service that has stopped can't say so. */
  signedOut(provider: string): void { this.set({ catalog: this.get().catalog.filter(item => !sameProvider(item.provider, provider)) }); }

  refresh(): Promise<void> {
    return this.app.operations.run("spaces", { label: "Refreshing your spaces…", failure: "Your spaces couldn't be refreshed" }, async ({ signal }) => {
      await this.service.read({ signal });
      await this.load(true, signal);
    });
  }

  private now(space: string): SpaceRow | undefined {
    const { status } = this.service.get();
    return status && this.rows(status).find(row => row.space === space);
  }

  /** The same without what runs in this window. */
  private stands(space: string): SpaceRow | undefined {
    const { status } = this.service.get();
    return status && spaceRows(status, this.get().catalog).find(row => row.space === space);
  }

  /** The service said how things stand. An add is over once its space is used here, a removal once nothing of the space is left, and a
   *  question that its row doesn't lead to any more closes without an answer. */
  private follow(): void {
    const { phase, status, reading } = this.service.get();
    if (phase !== "ready" || !status || reading === this.followed) return;
    this.followed = reading;
    this.tell();
    const signedIn = this.signedIn(), names = signedIn.map(nameOf);
    for (const name of this.lists.keys()) if (!names.includes(name)) this.lists.delete(name);
    const again = this.replaced();
    for (const account of signedIn) if (again || isAway(account)) this.list(account).owed = true;
    for (const space of Object.keys(this.get().attempts)) this.settle(space);
    // That a space didn't connect is over once its row says how it goes on.
    for (const row of spaceRows(status, this.get().catalog)) {
      const operation = this.app.operations.of(spaceKey(row.space));
      if (operation?.turns === "on" && !(operation.retriesApps && row.fix === APPS_FAILED) && speaks(row)) this.app.operations.dismiss(operation.key);
    }
    this.closeQuestions();
  }

  private closeQuestions(): void {
    for (const [space, asked] of Object.entries(this.get().questions)) {
      const row = this.now(space);
      if (!row || !(asked.kind === "remove" ? this.removable(row) : asked.kind === "move" ? row.custody : row.tried && same(this.target(row), asked.target))) this.question(space);
    }
  }

  /** What was tried is over once the service says so itself, and says it about the same space of the same sign-in. */
  private settle(space: string): void {
    const { attempts: { [space]: attempt }, catalog } = this.get(), { status } = this.service.get();
    if (!attempt || !status) return;
    const row = spaceRows(status, catalog).find(item => item.space === space);
    if (!row) return;
    if (attempt.kind === "remove") { if (row.gone && matches(this.target(row), attempt.target)) this.attempt(space); }
    else if (row.joined && proves(this.target(row), attempt.target)) {
      if (!attempt.cancelled) return this.used(space);
      this.attempt(space);
      this.note(space, ADDED_ANYWAY);
    }
  }

  private used(space: string): void {
    this.attempt(space);
    this.added = space;
    this.settled(space);
  }

  /** Nobody saw how this ended, so the row stays in review until the service says how the space stands. `target` is what it was about when it
   *  was sent. A sign-in that wasn't there yet was part of it. Only a fresh status can settle it at once. */
  private unseen(kind: Attempt["kind"], { space, label, provider }: Pick<SpaceRow, "space" | "label" | "provider">, target: Target, { cancelled, fresh = true }: { cancelled?: true; fresh?: boolean } = {}): void {
    this.attempt(space, { kind, label, target: { ...this.target({ space, provider }), ...target }, ...(cancelled ? { cancelled } : {}) });
    if (fresh && !cancelled) this.settle(space);
  }

  /** Whether the row offers to take the space off this computer now. One that is on its way out finishes by itself, unless nobody saw how
   *  its removal ended: a removal that failed can leave such a row too. */
  private removable({ space, group, fix }: SpaceRow): boolean {
    return group === "using" || fix?.action === "remove" || fix?.action === "check" && this.get().attempts[space]?.kind === "remove";
  }

  private async reread(space: string, signal: AbortSignal): Promise<SpaceRow | undefined> {
    await this.service.fresh(signal);
    return this.now(space);
  }

  /** Look where the space stands. The row says it. Where that still doesn't settle what was tried before, the person is asked about it. */
  private check(row: Pick<SpaceRow, "space" | "label" | "provider">): Promise<void> {
    const { space, label } = row;
    return this.app.operations.run(spaceKey(space), { label: "Checking…", failure: "Cotal couldn't check this space" }, async ({ signal }) => {
      const seen = await this.reread(space, signal), attempt = this.get().attempts[space];
      if (!attempt || !seen) return;
      if (attempt.kind === "remove") {
        if (seen.group !== "using" && this.removable(seen) && matches(this.target(seen), attempt.target)) this.review(row, await this.disconnectReview(space, signal));
        return;
      }
      // A space that is used here or on its way out says itself how it stands, and another one that has the name by now was never tried.
      if (!seen.tried) return;
      // Nobody wants it any more, and it isn't here.
      if (attempt.cancelled) this.attempt(space);
      else this.question(space, { kind: "add", lead: ADD_QUESTION.title(label), text: ADD_QUESTION.text, target: this.target(seen) });
    });
  }

  // Adding --------------------------------------------------------------------------------------------------------------------------

  /** The person answered the question about an add whose end nobody saw. The yes is for the space that the question was about, and only
   *  while nothing says how that one stands. */
  addAgain(row: SpaceRow): Promise<void> {
    const asked = this.get().questions[row.space], now = this.now(row.space);
    this.question(row.space);
    return asked?.kind === "add" && now?.tried && same(this.target(now), asked.target) ? this.add(now) : Promise.resolve();
  }

  /** Let a space run agents on this computer. Cancel ends it. Where the space may have been added by then, the row says so. */
  add(row: SpaceRow): Promise<void> {
    const { space, label } = row, target = this.target(row);
    this.note(space);
    this.question(space);
    let late = false;
    return this.app.operations.run(spaceKey(space), {
      label: "Connecting…", failure: `${label} didn't connect`, turns: "on",
      // Trying again is about the space that is on the list by then. For one that has left it there is nothing to try.
      again: error => {
        const now = spaceRows(this.service.get().status ?? {}, this.get().catalog).find(now => now.space === space);
        if (uncertain(error)) void this.check(row);
        else if (now) void this.add(now);
        else this.app.operations.dismiss(spaceKey(space));
      },
    }, async handle => {
      const { signal } = handle, on = { sent: false };
      try {
        await this.service.up(signal);
        await this.setUpOnceItAnswers(row, target, handle, on);
        on.sent = true;
        // Only the service's status can say how the space stands now.
        await this.service.answer(signal).catch(error => { throw signal.aborted ? error : new DaemonRefusal("OPERATION_UNKNOWN", `${label} was set up, but the background service doesn't answer now, so Cotal can't tell how it stands.`); });
        const now = this.now(space);
        if (now?.group === "using" && matches(this.target(now), target)) this.used(space); else this.unseen("add", row, target);
      } catch (error) {
        if (signal.aborted && !leftNothingOn(error) && (on.sent || uncertain(error))) { late = await this.cancelled(row, target); return; }
        const read = await this.service.read();
        if (uncertain(error)) {
          this.unseen("add", row, target, { fresh: read });
          // The service says already that the space is connected.
          if (read && !this.get().attempts[space]) return;
        } else {
          const previous = this.get().attempts[space];
          if (!signal.aborted && previous?.kind === "add" && matches(target, previous.target)) this.attempt(space);
          // It is on here, and its row says that it goes on by itself, or why it can't run and has the button for that. So nothing says it a
          // second time. A status from before proves none of that.
          const now = read ? this.stands(space) : undefined, here = now?.group === "using" && matches(this.target(now), target);
          if (here && speaks(now)) return;
          if (waitedForHost(error)) {
            const { reason } = here ? managerOf(this.service.get().status, space) ?? {} : {};
            throw new DaemonRefusal("OPERATION_FAILED", typeof reason === "string" && reason ? reason
              : this.service.get().phase === "stopped" ? "The background service was stopped before it could connect." : "Cotal couldn't confirm that it connected.");
          }
        }
        throw error;
      }
    }).then(() => late ? this.askRemove(row, false, true) : undefined);
  }

  /** Cancel came when the space may have been on its way already, and nobody said that it was taken back. What was sent before it shows
   *  within seconds, and this answers whether the space is on then. Only the person takes a space off this computer again: by then somebody may
   *  have turned it on in the dashboard. So they are asked. */
  private async cancelled(row: SpaceRow, target: Target): Promise<boolean> {
    const { space } = row;
    this.unseen("add", row, target, { cancelled: true });
    for (const end = Date.now() + LATE_MS; ;) {
      const read = await this.service.read(), now = read ? this.now(space) : undefined;
      if (now?.group === "using" && matches(this.target(now), target)) { this.attempt(space); this.note(space); return true; }
      if (!this.get().attempts[space]) return false;
      if (Date.now() >= end) { if (read && unhosted(this.service.get().status!, space)) this.attempt(space); return false; }
      await pause(500);
    }
  }

  /** Setup asks the space whether this computer may connect before it switches anything on. Where no answer comes, what the person wanted still
   *  stands, so it asks again until one does or until Cancel. `clicked` is what the row meant when they turned it on. */
  private async setUpOnceItAnswers(row: SpaceRow, clicked: Target, handle: Handle, on: { sent: boolean; line?: string }): Promise<void> {
    const { signal } = handle, listed = this.stands(row.space), meant = listed && this.target(listed);
    // While the service started, the list may have given this short name to another space, or somebody else signed in there. Nobody asked for that.
    if (!meant || !proves(meant, clicked)) throw new DaemonRefusal("OPERATION_FAILED", "Your spaces changed while Cotal was getting ready, so nothing was turned on. Look at the list, then try again.");
    // A service that was stopped at the click says only now who is signed in. What is asked for and what is checked are the same account.
    const { provider = COTAL_CLOUD_IDP } = meant;
    // It goes on only for what the service says now: it answers, nobody is stopping it, it could read the accounts, and the space's own row
    // names the account it belongs to and means the same space of the same person, who is signed in there.
    const stands = async (): Promise<boolean> => {
      if (!await this.service.read({ signal }) || this.service.turns() === "off") return false;
      const now = this.stands(row.space);
      return now?.provider !== undefined && same(this.target(now), meant) && (this.signIns() ?? []).some(idp => sameProvider(idp, now.provider));
    };
    for (let asked = 0; ; asked++) {
      try { await this.setUp(row.space, provider, handle, on); return; }
      catch (error) {
        if (on.sent || signal.aborted || codeOf(error) !== "UNREACHABLE" || !await stands()) throw error;
        on.line = NO_ANSWER;
        handle.update({ line: NO_ANSWER });
        await pause(ASK_AGAIN_MS[Math.min(asked, ASK_AGAIN_MS.length - 1)]!, signal);
        if (!await stands()) throw error;
      }
    }
  }

  private async setUp(space: string, provider: string, handle: Handle, on: { sent: boolean; /** Says more than the step setup is in. */ line?: string }): Promise<Answer> {
    return this.approvals.inTurn(handle, () => this.approvals.during(provider, handle, (signal, show) => this.app.bridge.request({ op: "setup", space, idp: provider }, { signal, onEvent: frame => {
      show(frame);
      if (frame.event !== "setup-progress" || !frame.progress) return;
      // Setup says this right before it switches the space on.
      if (frame.progress.step === "connect") on.sent = true;
      handle.update({ line: on.sent ? undefined : on.line ?? STEPS[frame.progress.step] });
    } })));
  }

  // Removing and moving ------------------------------------------------------------------------------------------------------------

  /** The switch on a space's row. It also takes back what it started and what can still be stopped. */
  turn(row: SpaceRow, on: boolean): void {
    const key = spaceKey(row.space), running = this.app.operations.busy(key) ? this.app.operations.of(key) : undefined;
    if (running?.way === "cancel" && running.turns) return this.app.operations.end(key);
    if (on) return void this.add(row);
    // A start goes on in the background service by itself, and turning the space off ends it there.
    if (running) this.app.operations.giveWay(key);
    void this.askRemove(row);
  }

  /** Turn a space off here. Where agents stop with it, or nobody can say whether any do, the person is asked first. After one whose end
   *  nobody saw, and after a Cancel that came too late, it looks whether there is still something to turn off, and asks in any case. */
  async askRemove(row: Named, failed = false, late = false): Promise<void> {
    const { space, label } = row, again = failed || late || this.get().attempts[space]?.kind === "remove";
    let idle: DisconnectReview | undefined;
    await this.app.operations.run(spaceKey(space), { label: REMOVAL_QUESTION.checking, failure: `${label} wasn't turned off`, turns: "off", again: () => void this.askRemove(row, failed, late) }, async ({ signal }) => {
      if (again) { const now = await this.reread(space, signal); if (!now || !this.removable(now)) return; }
      const review = await this.disconnectReview(space, signal);
      if (!again && review.agents?.length === 0) idle = review; else this.review(row, review, late ? REMOVAL_QUESTION.late(label) : undefined, late);
    });
    if (idle) await this.takeOff(row, idle);
  }

  /** Which agents stop when this space goes. */
  async disconnectReview(space: string, signal?: AbortSignal): Promise<DisconnectReview> {
    try { return readDisconnectReview(await this.app.bridge.request({ op: "service-disconnect-review", space }, { signal }), space); }
    catch (error) { throw unknownToService(error) ? new DaemonRefusal("VERSION_MISMATCH", REMOVAL_QUESTION.older) : error; }
  }

  private review({ space, label }: Named, review: DisconnectReview, lead = REMOVAL_QUESTION.title(label), late = false): void {
    this.question(space, { kind: "remove", review, late, lead, text: disconnectAgentsCopy(review) });
  }

  /** Take a space off this computer, for what the person was shown. With `provider` only while it is still that account's. */
  async disconnect(row: Pick<SpaceRow, "space" | "label" | "provider">, review: DisconnectReview, provider?: string): Promise<void> {
    const { space } = row, target = this.target(row);
    try {
      const { state, message } = await this.app.bridge.request({ op: "service-disconnect", space, ...(provider ? { provider } : {}), reviewed: reviewedDisconnect(review, provider !== undefined) });
      if (state !== "disconnected") throw new DaemonRefusal("OPERATION_UNKNOWN", typeof message === "string" ? message : "Cotal couldn't confirm that this space is off on this computer.");
      this.note(space);
      this.attempt(space);
      if (this.added === space) this.added = undefined;
    } catch (error) {
      if (uncertain(error)) this.unseen("remove", row, target);
      throw error;
    }
  }

  remove(row: Pick<SpaceRow, "space" | "label" | "provider">): Promise<void> {
    const { space } = row, asked = this.get().questions[space];
    if (asked?.kind !== "remove") return Promise.resolve();
    this.question(space);
    return this.takeOff(row, asked.review);
  }

  private async takeOff(row: Pick<SpaceRow, "space" | "label" | "provider">, review: DisconnectReview): Promise<void> {
    const { space, label } = row, now = this.now(space);
    // It is gone by itself meanwhile, or on its way. The row says so.
    if (!now || !this.removable(now)) return;
    await this.app.operations.run(spaceKey(space), { label: "Turning it off…", failure: `${label} wasn't turned off`, way: "leave", turns: "off", again: () => void this.askRemove(row, true) }, async () => {
      try { await this.disconnect(row, review); }
      catch (error) {
        if (!(error instanceof DaemonRefusal) || error.code !== "REVIEW_REQUIRED") throw error;
        this.review(row, error.review === undefined ? await this.disconnectReview(space) : readDisconnectReview(error.review, space), REMOVAL_QUESTION.changed);
      } finally { await this.service.read(); }
    });
  }

  /** The spaces that an account has on this computer and that can be removed now. One it could take over is still somebody else's. */
  of(provider: string): SpaceRow[] {
    const { status } = this.service.get();
    return status ? this.rows(status).filter(row => sameProvider(row.provider, provider) && !row.custody?.to && this.removable(row)) : [];
  }

  /** Another sign-in on this computer holds the space. Moving it takes it from there, so the person is asked about that holder first. */
  private askMove({ space, label, provider, custody }: SpaceRow, changed = false): void {
    if (custody) this.question(space, { kind: "move", custody, lead: MOVE_QUESTION.title(label, provider && hostOf(provider)), text: `${changed ? `${MOVE_QUESTION.changed} ` : ""}${MOVE_QUESTION.text(hostOf(custody.holder))}` });
  }

  move(row: Named): Promise<void> {
    const { space } = row, asked = this.get().questions[space], now = this.now(space);
    if (asked?.kind !== "move") return Promise.resolve();
    this.question(space);
    // Nobody else holds it any more, or somebody other than the question said.
    if (!now?.custody) return Promise.resolve();
    if (now.custody.holder !== asked.custody.holder || now.custody.candidate !== asked.custody.candidate) { this.askMove(now, true); return Promise.resolve(); }
    return this.app.operations.run(spaceKey(space), { label: "Moving this space to this account…", failure: "This space wasn't moved", way: "leave", again: () => void this.moveAgain(space) }, async () => {
      const { holder, candidate } = asked.custody;
      await this.app.bridge.request({ op: "space-recover", space, holder, candidate });
      await this.service.read();
    });
  }

  private moveAgain(space: string): Promise<void> {
    return this.app.operations.run(spaceKey(space), { label: "Checking who holds this space…", failure: "This space wasn't moved" }, async ({ signal }) => {
      const now = await this.reread(space, signal);
      if (now) this.askMove(now);
    });
  }

  keep(space: string): void { this.question(space); }

  // A name that is taken ------------------------------------------------------------------------------------------------------------

  /** Let the account's space have the name that an entry added by hand has here. The person said yes to what the row and its question say, and
   *  the service changes nothing where that isn't true any more. */
  take(row: TakenSpace): Promise<void> {
    const { space, permit } = row, key = takenKey(row);
    if (!permit) return Promise.resolve();
    return this.app.operations.run(key, {
      label: TAKEN_COPY.adding, failure: TAKEN_COPY.failed(row.label),
      // What the row says may not hold any more, so look first. Another yes is for the row as it stands then.
      again: error => void (uncertain(error) || codeOf(error) === "CONFLICT" || codeOf(error) === "OPERATION_PARTIAL" ? this.lookAgain(key) : this.take(row)),
    }, async ({ signal }) => {
      const { kept } = await this.app.bridge.request({ op: "space-replace", space, ...permit }, { signal });
      if (typeof kept === "string") this.app.tell(TAKEN_COPY.kept(space, kept));
      this.leftOpen = { ...this.leftOpen, rows: this.leftOpen.rows.filter(one => takenKey(one) !== key) };
      await this.load(false);
      await this.service.read();
    });
  }

  private lookAgain(key: string): Promise<void> {
    return this.app.operations.run(key, { label: TAKEN_COPY.checking, failure: "Your spaces couldn't be refreshed" }, async ({ signal }) => {
      await this.load(true, signal);
      await this.service.read({ signal });
    });
  }

  // The other buttons --------------------------------------------------------------------------------------------------------------

  /** Start a space's agent host again. Once this start is seen, the space's own status says how it goes on. */
  start(row: SpaceRow): Promise<void> {
    const { space, label } = row, retry = row.fix === APPS_FAILED;
    return this.app.operations.run(spaceKey(space), {
      label: retry ? APP_RETRY_COPY.running : "Connecting…", failure: retry ? APP_RETRY_COPY.failed : `${label} didn't connect`,
      way: "leave", turns: "on", ...(retry ? { retriesApps: true as const } : {}),
      again: error => void (uncertain(error) ? this.check(row) : this.start(this.now(space) ?? row)),
    }, async () => {
      const host = () => managerOf(this.service.get().status, space), before = host();
      const answer = this.app.bridge.request({ op: "manager-start", space });
      answer.catch(() => undefined);
      const seen = async () => {
        for (const end = Date.now() + START_SEEN_MS; Date.now() < end;) {
          await pause(500);
          const now = await this.service.read() ? host() : undefined;
          if (now && startedSince(now, before)) return now;
        }
        return answer;
      };
      // This retry can start the space before it has finished getting its apps ready.
      const { state, reason, startupFailure } = retry ? await answer : await Promise.race([answer, seen()]);
      const status = await this.service.read() ? this.service.get().status : undefined;
      const now = status && this.stands(space);
      if (retry && state === "answering" && now?.fix === APPS_FAILED) {
        if (startedSince(managerOf(status, space), before)) throw new AppRetryFailed();
        // The same host still runs. It names a reason where a workflow in the space keeps it from starting again.
        throw new DaemonRefusal("OPERATION_FAILED", typeof reason === "string" ? APP_RETRY_COPY.waitsForWorkflow : "");
      }
      if (runs({ state })) return;
      // As the service sees it now, without what runs in this window: it was turned off meanwhile or is on its way out, it is connected or goes on
      // by itself, or the row has a button of its own, as for most of what can be missing. What an earlier status said doesn't hide why it didn't
      // start.
      if (status && now?.group !== "using" || now && (now.word !== "Needs you" || helps(now))) return;
      throw startupFailure === "sign-in-required" ? new DaemonRefusal("NOT_SIGNED_IN", "This computer is not signed in.") : new DaemonRefusal("OPERATION_FAILED", typeof reason === "string" ? reason : "");
    });
  }

  /** The button on a row, whatever it is for. */
  fix(row: SpaceRow): Promise<void> {
    const stands = () => { const fix = this.now(row.space)?.fix; return fix?.action === row.fix?.action && fix?.label === row.fix?.label; };
    switch (row.fix?.action) {
      case "recover": return Promise.resolve(this.askMove(row));
      case "start": return this.start(row);
      case "check": return this.check(row);
      case "remove": return this.askRemove(row);
      case "restart-service": return Promise.resolve(this.app.ask("restart"));
      // The connections belong to the computer and not to one space, and so does what puts them right.
      case "connectors": return this.fixes.settle("", row.fix.label, "Setting up agent apps…", stands);
      case "fix": return this.fixes.settle(row.space, row.fix.label, DOING[row.fix.label] ?? "Finishing…", stands);
      default: return Promise.resolve();
    }
  }

  private question(space: string, ask?: SpaceQuestion): void { this.set({ questions: put(this.get().questions, space, ask) }); }
  private attempt(space: string, attempt?: Attempt): void { this.set({ attempts: put(this.get().attempts, space, attempt) }); }
  private note(space: string, text = ""): void { this.set({ notes: put(this.get().notes, space, text || undefined) }); }
}

const same = (a: Target, b: Target): boolean => proves(a, b) && proves(b, a);

function put<T>(all: Readonly<Record<string, T>>, space: string, value: T | undefined): Readonly<Record<string, T>> {
  const { [space]: _, ...rest } = all;
  return value === undefined ? rest : { ...rest, [space]: value };
}

/** The entries of a saved list. One that makes no sense says nothing about the others. */
function savedSpaces(value: readonly unknown[]): AccountSpace[] {
  return value.flatMap(item => {
    const row = item as Record<string, unknown> | null, text = (field: string) => typeof row![field] === "string" ? row![field] as string : undefined;
    const space = row && typeof row === "object" ? text("space") : undefined;
    if (!space || row!.mode !== "user") return [];
    const [provider, catalogId, kind, role] = [text("idp"), text("catalogId"), text("kind"), text("role")];
    return [{ space, label: text("label") ?? "", ...(provider ? { provider } : {}), ...(catalogId ? { catalogId } : {}), ...(kind ? { kind } : {}), ...(role ? { role } : {}) }];
  });
}

const runs = (manager: { state?: unknown } | undefined): boolean => ["starting", "restarting", "answering"].includes(String(manager?.state));
/** Only a start from after the button counts. A host that was already up or on its way proves nothing. */
const startedSince = (now: ReturnType<typeof managerOf>, before: ReturnType<typeof managerOf>): boolean => runs(now) && (!runs(before) || now?.pid !== undefined && now.pid !== before?.pid);

const STEPS: Record<string, string> = {
  install: "Getting the background service ready…", "sign-in": "Checking your sign-in…", discover: "Found your space.",
  applications: "Looking for your agent apps…",
};
const DOING: Record<string, string> = {
  "Finish turning it off": "Turning it off…", "Remove old registration": "Removing the old registration…", "Register again": "Registering this computer again…", "Try again": "Trying again…",
};
