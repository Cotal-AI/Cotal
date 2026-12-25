import { codeOf, uncertain, unknownToService, type Answer } from "../lib/bridge";
import type { Handle } from "../lib/operations";
import { pause } from "../lib/pause";
import { Store } from "../lib/store";
import { accountSpace, approvalFailure, catalogRefreshNotice, COTAL_CLOUD_IDP, DaemonRefusal, sameProvider, type AccountSpace } from "../model";
import { disconnectAgentsCopy, readDisconnectReview, reviewedDisconnect, type DisconnectReview } from "../removal";
import { accountsOf, managerOf, spaceRows, unhosted, type Attempt, type SpaceRow, type Status } from "../space-rows";
import { ADD_QUESTION, MOVE_QUESTION, REMOVAL_QUESTION } from "../surface-copy";
import { hostOf } from "./accounts";
import type { Approvals } from "./approvals";
import type { Context } from "./context";
import type { Fixes } from "./fixes";
import { instanceOf, type Service } from "./service";

/** What the person is asked on a space's row before it changes. The yes counts for what the question showed and nothing else. */
export type SpaceQuestion =
  | { readonly kind: "add"; readonly text: string; readonly lead: string }
  | { readonly kind: "remove"; readonly text: string; readonly lead: string; readonly review: DisconnectReview }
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
  /** What the last refresh could not do. */
  readonly notice: string;
  readonly questions: Readonly<Record<string, SpaceQuestion>>;
  /** What adding a space left open, where the service's status doesn't say it. */
  readonly notes: Readonly<Record<string, string>>;
  /** The adds and removals whose end nobody saw. */
  readonly attempts: Readonly<Record<string, Attempt>>;
  /** For hosts without account computers: how this computer's registration in a space stands, which its status doesn't say. */
  readonly sharing: Readonly<Record<string, string>>;
}

type Named = Pick<SpaceRow, "space" | "label">;
const START_SEEN_MS = 5_000;
/** How long a space gets to end here after a cancelled add. */
const OFF_MS = 15_000;
const UNREADABLE = "Some of your spaces couldn't be read on this computer, so there may be more than these.";
/** The space's owner or the service still has to do something about these, so they change by themselves. */
const UNSETTLED = new Set([undefined, "approval-pending", "registering", "connecting", "unavailable"]);
export const spaceKey = (space: string): string => `space:${space}`;

/** The person's spaces. Each row is changed by itself, so adding one never waits for another. */
export class Spaces extends Store<SpacesState> {
  private asked = 0;
  private taken = 0;
  private refreshed = 0;
  private followed = 0;
  private sharingOf = "";
  private sharingRun = 0;
  /** The space that was added here last, which is the one the dashboard opens with. */
  added: string | undefined;
  /** A space that was added is in use. */
  settled: (space: string) => void = () => {};

  constructor(private readonly app: Context, private readonly service: Service, private readonly approvals: Approvals, private readonly fixes: Fixes) {
    super({ catalog: [], names: {}, loaded: false, notice: "", questions: {}, notes: {}, attempts: {}, sharing: {} });
    service.subscribe(() => this.follow());
  }

  readonly label = (space: string): string => { const { catalog, names } = this.get(); return accountSpace(catalog.find(item => item.space === space), names[space] ?? space).label; };

  /** Every space as it stands by this status, with what this window knows beside it. */
  rows(status: Status, now?: number): SpaceRow[] {
    const { catalog, names, loaded, partial, attempts, sharing } = this.get();
    return spaceRows(status, catalog, { now, names, attempts, sharing, listed: loaded && !partial });
  }

  /** Read the saved lists, or with `refresh` ask the accounts for them first. A failure is said on the page and changes nothing. */
  async load(refresh: boolean, signal?: AbortSignal): Promise<void> {
    const n = ++this.asked;
    try {
      const result = await this.app.bridge.request({ op: "spaces", refresh }, { signal });
      if (!Array.isArray(result.spaces)) throw new DaemonRefusal("OPERATION_FAILED", "The background service returned no space list.");
      // A plain read is as old as its question. A refresh saves its lists right before it answers, so it is as new as its answer.
      if (n < (refresh ? this.refreshed : this.taken)) return;
      if (refresh) this.refreshed = n;
      this.taken = refresh ? ++this.asked : n;
      const read = savedSpaces(result.spaces), partial = Number(result.unreadable) > 0, before = this.get();
      this.set({
        loaded: true,
        unread: false,
        partial,
        // A list with gaps takes nothing away that was known before.
        catalog: partial ? [...read, ...before.catalog.filter(({ space }) => !read.some(item => item.space === space))] : read,
        names: { ...before.names, ...Object.fromEntries(read.filter(({ label }) => label.trim()).map(({ space, label }) => [space, label])) },
        ...(partial ? { notice: UNREADABLE } : before.partial ? { notice: "" } : {}),
      });
      // The list says by itself that it has gaps, so what else the refresh has to say comes first.
      if (refresh) this.set({ notice: catalogRefreshNotice({ ...result, unreadable: 0 }) || (partial ? UNREADABLE : "") });
      this.readSharing();
    } catch (error) {
      const unseen = uncertain(error);
      if (signal?.aborted && !unseen) throw error;
      this.set({ unread: !this.get().loaded });
      if (!refresh) return;
      this.set({ notice: unseen ? "Cotal stopped waiting before the refresh ended. The list may be out of date." : error instanceof DaemonRefusal ? "Your spaces couldn't be refreshed. The list may be out of date." : (error as Error).message });
      // It may have saved a newer list before it ended.
      if (unseen) await this.load(false);
    }
  }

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

  /** The service said how things stand. An add is over once its space is used here, a removal once nothing of the space is left, and a
   *  question that its row doesn't lead to any more closes without an answer. */
  private follow(): void {
    const { phase, status, reading } = this.service.get();
    if (phase !== "ready" || !status || reading === this.followed) return;
    this.followed = reading;
    for (const space of Object.keys(this.get().attempts)) this.settle(space);
    for (const [space, { kind }] of Object.entries(this.get().questions)) {
      const row = this.now(space);
      if (!row || !(kind === "remove" ? this.removable(row) : kind === "move" ? row.custody : this.get().attempts[space])) this.question(space);
    }
    this.readSharing();
  }

  private settle(space: string): void {
    const { attempts: { [space]: attempt }, catalog, sharing } = this.get(), { status } = this.service.get();
    if (!attempt || !status) return;
    const row = spaceRows(status, catalog, { sharing }).find(item => item.space === space);
    if (attempt.kind === "remove") { if (row?.gone) this.attempt(space); }
    else if (row?.group === "using" && (!attempt.provider || !row.provider || sameProvider(row.provider, attempt.provider))) this.used(space);
  }

  private used(space: string): void {
    this.attempt(space);
    this.added = space;
    this.settled(space);
  }

  /** Nobody saw how this ended, so the row stays in review until the service says how the space stands. */
  private unseen(kind: Attempt["kind"], { space, label, provider }: Pick<SpaceRow, "space" | "label" | "provider">): void {
    const sub = accountsOf(this.service.get().status).find(account => sameProvider(account.idpUrl, provider))?.sub;
    this.attempt(space, { kind, label, ...(provider ? { provider } : {}), ...(sub ? { sub } : {}) });
    this.settle(space);
  }

  /** Whether the row offers to take the space off this computer now. One that is on its way out finishes by itself. */
  private removable({ space, group, fix }: SpaceRow): boolean {
    return group === "using" || fix?.action === "remove" || fix?.action === "check" && this.get().attempts[space]?.kind === "remove";
  }

  /** Ask the service about the registrations that its status leaves out, one after the other, whenever something changed about them. */
  private readSharing(again = false): void {
    const { phase, status } = this.service.get();
    if (phase !== "ready" || !status) return;
    // An account whose host keeps the record says it by itself, or can't while it is signed out.
    const own = (provider: string | undefined) => { const account = accountsOf(status).find(item => sameProvider(item.idpUrl, provider)); return account && (account.mode === "per-space" || account.hostSupport === "unsupported"); };
    const spaces = this.rows(status).filter(row => !row.managed && (own(row.provider) ?? managerOf(status, row.space) !== undefined)).map(row => row.space).sort();
    const now = JSON.stringify([instanceOf(status), spaces.map(space => { const host = managerOf(status, space); return [space, host?.state, host?.instanceId, host?.hostingIntent]; })]);
    const ask = now !== this.sharingOf ? spaces : again ? spaces.filter(space => UNSETTLED.has(this.get().sharing[space])) : [];
    this.sharingOf = now;
    if (ask.length) void this.ask(ask);
  }

  private async ask(spaces: readonly string[]): Promise<void> {
    const run = ++this.sharingRun;
    for (const space of spaces) {
      const { state } = await this.app.bridge.request({ op: "service-status", space }, { background: true }).catch((): Answer => ({}));
      if (typeof state === "string") this.shares(space, state);
      if (run !== this.sharingRun) return;
    }
  }

  /** An owner's approval arrives without a word from the service. */
  tick(): void { this.readSharing(true); }

  private async reread(space: string, signal: AbortSignal): Promise<SpaceRow | undefined> {
    await this.service.fresh(signal);
    return this.now(space);
  }

  /** Look where the space stands. The row says it. Where that still doesn't settle what was tried before, the person is asked about it. */
  private check(row: Pick<SpaceRow, "space" | "label" | "provider">): Promise<void> {
    const { space, label } = row;
    return this.app.operations.run(spaceKey(space), { label: "Checking…", failure: "Cotal couldn't check this space" }, async ({ signal }) => {
      const now = await this.reread(space, signal), attempt = this.get().attempts[space];
      if (!now?.managed) { await this.ask([space]); this.settle(space); }
      if (!attempt || !this.get().attempts[space]) return;
      if (attempt.kind === "add") this.question(space, { kind: "add", lead: ADD_QUESTION.title(label), text: ADD_QUESTION.text });
      else await this.askReview(row, signal);
    });
  }

  // Adding --------------------------------------------------------------------------------------------------------------------------

  /** Let a space run agents on this computer. Cancel ends it, and switches the space off again where it was on by then. */
  add(row: SpaceRow): Promise<void> {
    const { space, label } = row;
    this.note(space);
    this.question(space);
    return this.app.operations.run(spaceKey(space), {
      label: `Adding ${label}…`, failure: `${label} wasn't added`, again: error => void (uncertain(error) ? this.check(row) : this.add(row)),
    }, async handle => {
      const { signal } = handle, on = { sent: false };
      try {
        await this.service.up(signal);
        const { state } = await this.setUp(row, handle, on);
        on.sent = true;
        // Only the service's status can say how the space stands now, and what it doesn't say is noted on the row.
        await this.service.answer(signal).catch(error => { throw signal.aborted ? error : new DaemonRefusal("OPERATION_UNKNOWN", `${label} was set up, but the background service doesn't answer now, so Cotal can't tell how it stands.`); });
        if (typeof state === "string") this.shares(space, state);
        if (this.now(space)?.group === "using") this.used(space); else this.unseen("add", row);
      } catch (error) {
        if (signal.aborted && (on.sent || uncertain(error))) return await this.takeBack(row);
        await this.service.read();
        // The request is with the space's owner, and the row says so.
        if (codeOf(error) === "APPROVAL_PENDING") return;
        if (uncertain(error)) this.unseen("add", row);
        throw error;
      }
    });
  }

  private async setUp({ space, provider = COTAL_CLOUD_IDP }: SpaceRow, handle: Handle, on: { sent: boolean }): Promise<Answer> {
    const { signal, update } = handle;
    let done = () => {};
    try {
      return await this.approvals.inTurn(handle, () => this.app.bridge.request({ op: "setup", space, idp: provider }, { signal, onEvent: frame => {
        if (frame.event === "login-prompt" && frame.prompt) { done = this.approvals.ask(provider, frame.prompt); update({ line: "Waiting for your approval in the browser." }); }
        if (frame.event !== "setup-progress" || !frame.progress) return;
        // Setup says this right before it switches the space on.
        if (frame.progress.step === "connect") on.sent = true;
        update({ line: STEPS[frame.progress.step] });
      } }));
    } finally { done(); }
  }

  /** Cancel came when the space may have been on already. Where the host keeps this computer's record it is switched off again, and that is
   *  only taken for done once the host took that and the service shows nothing of it here. Another host has no such switch, so the row says
   *  that the space is here. */
  private async takeBack(row: SpaceRow): Promise<void> {
    const { space, label } = row, read = await this.service.read(), now = read ? this.now(space) : undefined;
    if (read && !(now?.managed ?? row.managed)) {
      if (now?.group === "using") this.note(space, "It was added before Cancel reached it. Choose Remove if you don't want it on this computer.");
      else this.unseen("add", row);
      return;
    }
    if (read && await this.app.bridge.request({ op: "space-intent", space, enabled: false }).then(() => true, () => false)) {
      for (const end = Date.now() + OFF_MS; Date.now() < end; await pause(500)) if (await this.service.read() && this.off(space)) return this.attempt(space);
    }
    this.unseen("add", row);
    throw new DaemonRefusal("OPERATION_UNKNOWN", `Cotal couldn't confirm that ${label} is off this computer again.`);
  }

  private off(space: string): boolean {
    const { status } = this.service.get(), { catalog } = this.get();
    return status !== undefined && unhosted(status, space) && (spaceRows(status, catalog).find(row => row.space === space)?.group ?? "other") === "other";
  }

  // Removing and moving ------------------------------------------------------------------------------------------------------------

  /** Read which agents a removal stops, then ask. With `again` it first looks whether there is still something to remove. */
  askRemove(row: Named, again = false): Promise<void> {
    const { space, label } = row;
    return this.app.operations.run(spaceKey(space), { label: REMOVAL_QUESTION.checking, failure: `${label} wasn't removed` }, async ({ signal }) => {
      if (again) { const now = await this.reread(space, signal); if (!now || !this.removable(now)) return; }
      await this.askReview(row, signal);
    });
  }

  private async askReview(row: Named, signal?: AbortSignal): Promise<void> { this.review(row, await this.disconnectReview(row.space, signal)); }

  /** Which agents stop when this space goes. */
  async disconnectReview(space: string, signal?: AbortSignal): Promise<DisconnectReview> {
    try { return readDisconnectReview(await this.app.bridge.request({ op: "service-disconnect-review", space }, { signal }), space); }
    catch (error) { throw unknownToService(error) ? new DaemonRefusal("VERSION_MISMATCH", REMOVAL_QUESTION.older) : error; }
  }

  private review({ space, label }: Named, review: DisconnectReview, lead = REMOVAL_QUESTION.title(label)): void {
    this.question(space, { kind: "remove", review, lead, text: disconnectAgentsCopy(review) });
  }

  /** Take a space off this computer, for what the person was shown. With `provider` only while it is still that account's. */
  async disconnect(row: Pick<SpaceRow, "space" | "label" | "provider">, review: DisconnectReview, provider?: string): Promise<void> {
    const { space } = row;
    try {
      const { state, message } = await this.app.bridge.request({ op: "service-disconnect", space, ...(provider ? { provider } : {}), reviewed: reviewedDisconnect(review, provider !== undefined) });
      if (["unavailable", "refused", "local-state-error"].includes(String(state))) throw new DaemonRefusal("OPERATION_UNKNOWN", typeof message === "string" ? message : "Cotal couldn't confirm that this space was removed from this computer.");
      this.note(space);
      this.attempt(space);
      if (this.added === space) this.added = undefined;
      if (typeof state === "string") this.shares(space, state);
    } catch (error) {
      if (uncertain(error)) this.unseen("remove", row);
      throw error;
    }
  }

  remove(row: Pick<SpaceRow, "space" | "label" | "provider">): Promise<void> {
    const { space, label } = row, asked = this.get().questions[space], now = this.now(space);
    if (asked?.kind !== "remove") return Promise.resolve();
    this.question(space);
    // It is gone by itself meanwhile, or on its way. The row says so.
    if (!now || !this.removable(now)) return Promise.resolve();
    return this.app.operations.run(spaceKey(space), { label: `Removing ${label}…`, failure: `${label} wasn't removed`, way: "leave", again: () => void this.askRemove(row, true) }, async () => {
      try { await this.disconnect(row, asked.review); }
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
  private askMove({ space, label, custody }: SpaceRow, lead = MOVE_QUESTION.title(label, custody?.to && hostOf(custody.to))): void {
    if (custody) this.question(space, { kind: "move", custody, lead, text: MOVE_QUESTION.text(hostOf(custody.holder)) });
  }

  move(row: Named): Promise<void> {
    const { space } = row, asked = this.get().questions[space], now = this.now(space);
    if (asked?.kind !== "move") return Promise.resolve();
    this.question(space);
    // Nobody else holds it any more, or somebody other than the question said.
    if (!now?.custody) return Promise.resolve();
    if (now.custody.holder !== asked.custody.holder || now.custody.candidate !== asked.custody.candidate) { this.askMove(now, MOVE_QUESTION.changed); return Promise.resolve(); }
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

  // The other buttons --------------------------------------------------------------------------------------------------------------

  /** Ask the space's owner again to allow this computer. */
  askAgain(row: SpaceRow): Promise<void> {
    const { space } = row;
    return this.app.operations.run(spaceKey(space), { label: "Asking the space owner again…", failure: "The request wasn't sent", way: "leave", again: error => void (uncertain(error) ? this.check(row) : this.askAgain(row)) }, async () => {
      const result = await this.app.bridge.request({ op: "register-again", space });
      if (!["approval-required", "pending", "registered"].includes(String(result.outcome))) throw new DaemonRefusal("OPERATION_FAILED", approvalFailure(String(result.reason ?? result.outcome)).text);
      await this.service.read();
    });
  }

  /** Start a space's agent host again. Once this start is seen, the space's own status says how it goes on. */
  start(row: SpaceRow): Promise<void> {
    const { space, label } = row;
    return this.app.operations.run(spaceKey(space), { label: `Starting ${label}…`, failure: `${label} didn't start`, way: "leave", again: error => void (uncertain(error) ? this.check(row) : this.start(row)) }, async () => {
      const host = () => managerOf(this.service.get().status, space), before = host();
      const answer = this.app.bridge.request({ op: "manager-start", space });
      answer.catch(() => undefined);
      const seen = async () => {
        for (const end = Date.now() + START_SEEN_MS; Date.now() < end;) {
          await pause(500);
          const now = await this.service.read() ? host() : undefined;
          // Only a start from after the button counts. A host that was already up or on its way proves nothing.
          if (now && runs(now) && (!runs(before) || now.pid !== undefined && now.pid !== before?.pid)) return now;
        }
        return answer;
      };
      const { state, reason, startupFailure } = await Promise.race([answer, seen()]);
      await this.service.read();
      if (runs({ state })) return;
      // The row has a button of its own for most of what can be missing.
      const fix = this.now(space)?.fix;
      if (fix && fix.action !== "start" && fix.action !== "check") return;
      throw startupFailure === "sign-in-required" ? new DaemonRefusal("NOT_SIGNED_IN", "This computer is not signed in.") : new DaemonRefusal("OPERATION_FAILED", typeof reason === "string" ? reason : "");
    });
  }

  /** The button on a row, whatever it is for. */
  fix(row: SpaceRow): Promise<void> {
    switch (row.fix?.action) {
      case "ask-again": return this.askAgain(row);
      case "recover": return Promise.resolve(this.askMove(row));
      case "start": return this.start(row);
      case "check": return this.check(row);
      case "remove": return this.askRemove(row);
      case "restart-service": return Promise.resolve(this.app.ask("restart"));
      case "fix": return this.fixes.settle(row.space, row.fix.label, DOING[row.fix.label] ?? "Finishing…");
      default: return Promise.resolve();
    }
  }

  private question(space: string, ask?: SpaceQuestion): void { this.set({ questions: put(this.get().questions, space, ask) }); }
  private attempt(space: string, attempt?: Attempt): void { this.set({ attempts: put(this.get().attempts, space, attempt) }); }
  private shares(space: string, state: string): void { this.set({ sharing: put(this.get().sharing, space, state) }); }
  private note(space: string, text = ""): void { this.set({ notes: put(this.get().notes, space, text || undefined) }); }
}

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

const STEPS: Record<string, string> = {
  install: "Getting the background service ready…", "sign-in": "Checking your sign-in…", discover: "Found your space.",
  manager: "Starting the agent host…", applications: "Looking for your agent apps…", register: "Registering this computer…", connect: "Connecting…",
};
const DOING: Record<string, string> = {
  "Register again": "Registering this computer again…", "Finish removing": "Removing this space…", "Remove old registration": "Removing the old registration…", "Try again": "Trying again…",
};
