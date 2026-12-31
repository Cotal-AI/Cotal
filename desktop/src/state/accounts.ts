import { codeOf, uncertain, unknownToService } from "../lib/bridge";
import { Store } from "../lib/store";
import { accessChanged, accessFailureCopy, accessMore, accessResultCopy, accessRestored, accessTargets, ACCESS_QUESTION, accessTargetCopy, changedLogoutAccount, logoutOutcome, logoutRequest, logoutReviewCopy, logoutReviewRequest, reviewedLogout, reviewFor, reviewRequired, type LogoutReview } from "../logout-review";
import { addressToType, canonicalProvider, conversationLogoutNotice, DaemonRefusal, hostOf, isCotalCloudIdp, keptCredentialsNotice, localOnlyLogoutNotice, sameProvider, type AccessTarget, type LogoutFile, type LogoutRecoveryAction } from "../model";
import { disconnectAgentsCopy, readDisconnectReview, type DisconnectReview } from "../removal";
import { SIGN_IN_FILE_RESTART, signInFile, type DamagedSignIn, type SignInFileIssue } from "../sign-in-file";
import { accountsHere, type SpaceRow } from "../space-rows";
import { ACCOUNT_SPACES_QUESTION, REMOVAL_QUESTION } from "../surface-copy";
import type { Approvals } from "./approvals";
import type { Context } from "./context";
import type { Fixes } from "./fixes";
import { instanceOf, type Service } from "./service";
import type { Spaces } from "./spaces";

/** A space of the account, and what its removal stops. */
interface SpaceReview { readonly row: SpaceRow; readonly review: DisconnectReview }

/** What the person is asked before an account on this computer changes. */
export type AccountQuestion =
  | { readonly kind: "sign-out"; readonly text: string; readonly lead?: string; readonly review: LogoutReview; readonly file?: LogoutFile }
  | { readonly kind: "access"; readonly text: string; readonly lead?: string; readonly items: readonly string[]; readonly targets: readonly AccessTarget[]; readonly file?: LogoutFile }
  | { readonly kind: "spaces"; readonly text: string; readonly lead?: string; readonly items: readonly string[]; readonly reviews: readonly SpaceReview[] };

/** How it ended, where the row itself does not say it. */
export interface AccountOutcome { readonly text: string; readonly detail?: string; readonly action: LogoutRecoveryAction | { readonly kind: "spaces"; readonly label: string }; readonly problem: boolean }

/** Both by the account's address in its one form, however the service writes it. */
export interface AccountsState {
  readonly questions: Readonly<Record<string, AccountQuestion>>;
  readonly outcomes: Readonly<Record<string, AccountOutcome>>;
  readonly repair?: { readonly issue: SignInFileIssue; readonly provider: string; readonly intent: "sign-in" | "sign-out" };
  readonly confirming?: boolean;
  readonly deleting?: boolean;
  readonly deleteFailed?: boolean;
  readonly repairRestart?: string;
  readonly repairReading?: number;
  /** The run of the service that was asked to delete the file and was too old for it. */
  readonly repairRun?: string;
}

export const accountKey = (provider: string): string => `account:${canonicalProvider(provider)}`;
export const SIGN_IN_FILE_OPERATION = "sign-in-file";
const without = <T>(all: Readonly<Record<string, T>>, provider: string): Readonly<Record<string, T>> => { const { [canonicalProvider(provider)]: _, ...rest } = all; return rest; };

/** Signing in and out. Each account has its own row. Two sign-ins take turns, because the background service takes one at a time. */
export class Accounts extends Store<AccountsState> {
  /** What was said about MCP servers after a sign-in, and how many sign-ins there were then. */
  private mcp: { readonly notice: number; readonly signIns?: number } | undefined;
  /** What was said after signing out of an account, and what of it still holds once the person is signed in there again. */
  private readonly signOuts = new Map<string, { readonly notice: number; readonly holds: string }>();

  constructor(private readonly app: Context, private readonly service: Service, private readonly spaces: Spaces, private readonly approvals: Approvals, private readonly fixes: Fixes) {
    super({ questions: {}, outcomes: {} });
  }

  signIn(address: string): Promise<boolean | undefined> {
    const provider = canonicalProvider(address);
    this.clear(provider);
    return this.app.operations.run(accountKey(provider), { label: `Signing in to ${hostOf(provider)}…`, failure: "Sign-in didn't finish", again: error => void (uncertain(error) ? this.check(provider) : this.signIn(provider)) }, async handle => {
      const { signal, update } = handle;
      update({ line: "Starting the background service…" });
      await this.service.up(signal);
      const result = await this.approvals.inTurn(handle, () => {
        update({ line: "Opening your browser…" });
        return this.approvals.during(provider, handle, (signal, show) => this.app.bridge.request({ op: "login", idp: provider }, { signal, onEvent: show }));
      }).catch(error => {
        if (handle.live() && this.offerRepair(error, provider, "sign-in")) return undefined;
        throw error;
      });
      if (!result) return false;
      if (result.outcome !== "signed-in") {
        // Only another server's address was typed, so only there can it be the wrong one.
        const reason = String(result.reason ?? "refused"), typed = !isCotalCloudIdp(provider);
        throw new DaemonRefusal(typed && result.notCotal === true ? "NOT_COTAL" : reason === "unreachable" ? typed ? "ADDRESS_UNREACHABLE" : "SIGN_IN_UNREACHABLE" : reason.toUpperCase().replaceAll("-", "_"), String(result.message ?? "Sign-in was not completed."));
      }
      update({ line: "Reading your spaces…", way: "leave" });
      // The service names the account first, so that the list counts as its own.
      await this.service.read();
      await this.spaces.load(true);
      this.signedInAgain(provider);
      const kept = keptCredentialsNotice(result);
      if (kept) this.app.tell(kept);
      if (typeof result.mcpNotice === "string" && result.mcpNotice) this.mcp = { notice: this.app.tell(result.mcpNotice), signIns: this.spaces.signIns()?.length };
      return true;
    });
  }

  askRepair(issue: DamagedSignIn, provider: string, intent: "sign-in" | "sign-out"): void {
    if (!this.get().deleting) this.set({ repair: { issue, provider, intent }, confirming: true, deleteFailed: false, repairRestart: undefined, repairReading: this.service.get().reading });
  }

  cancelRepair(): void { this.set({ repair: undefined, confirming: false, deleteFailed: false, repairRestart: undefined, repairReading: undefined, repairRun: undefined }); }

  async confirmRepair(): Promise<void> {
    const { repair, confirming, deleting } = this.get();
    if (deleting || !confirming || repair?.issue.kind !== "damaged") return;
    // The run that is asked, taken before the request, because the service can be replaced while it is under way.
    const digest = repair.issue.digest, run = instanceOf(this.service.get().status);
    await this.app.operations.run(SIGN_IN_FILE_OPERATION, { label: "Checking the saved sign-in file…", failure: "Cotal couldn't check the file", way: "leave" }, async () => {
      this.set({ confirming: false, deleting: true });
      let reopen = false;
      try {
        const result = await this.app.bridge.request({ op: "logout", idp: repair.provider, deleteDamagedSession: digest });
        reopen = result.damagedSession === "deleted" && repair.intent === "sign-in";
        this.cancelRepair();
      } catch (error) {
        this.repairRefused(error, repair, run);
      } finally {
        await this.service.read();
        this.set({ deleting: false });
        this.readSignInFile();
      }
      if (reopen) void this.signIn(repair.provider);
    });
  }

  private repairRefused(error: unknown, { provider, intent }: NonNullable<AccountsState["repair"]>, run: string | undefined): void {
    if (this.offerRepair(error, provider, intent)) return;
    if (error instanceof DaemonRefusal && error.detail?.damagedSessionKept === true) {
      this.set({ deleteFailed: true, repairReading: this.service.get().reading });
      return;
    }
    if (unknownToService(error)) {
      const now = instanceOf(this.service.get().status);
      // Another run is known by now, so the restart that would be asked for has happened, also when the next look fails.
      if (run !== undefined && now !== undefined && now !== run) return this.cancelRepair();
      this.set({ repairRestart: SIGN_IN_FILE_RESTART, repairReading: this.service.get().reading, repairRun: run ?? now });
      return;
    }
    this.cancelRepair();
  }

  private offerRepair(error: unknown, provider: string, intent: "sign-in" | "sign-out"): boolean {
    const issue = error instanceof DaemonRefusal && signInFile(error.detail?.signInFile);
    if (!issue) return false;
    this.set({ repair: { issue, provider, intent }, confirming: false, deleteFailed: false, repairRestart: undefined, repairReading: this.service.get().reading });
    return true;
  }

  /** Clear a refusal only when a later read establishes that the saved file can be used, or that the service which was too old to delete it
   *  has restarted, however that happened. */
  readSignInFile(): void {
    const { repairReading, repairRestart, repairRun, confirming, deleting } = this.get(), { status, reading } = this.service.get();
    if (repairReading === undefined || reading <= repairReading || confirming || deleting) return;
    const run = instanceOf(status), restarted = repairRestart !== undefined && repairRun !== undefined && run !== undefined && run !== repairRun;
    if (status?.signInFileReadable === true || restarted) return this.cancelRepair();
    // Nothing was known about the service when it was asked, so the first run that is seen stands for the one that refused.
    if (repairRestart !== undefined && repairRun === undefined && run !== undefined) this.set({ repairRun: run });
  }

  /** The message of the last sign-out goes, except for what still holds. One that the person closed stays closed. */
  private signedInAgain(provider: string): void {
    const said = this.signOuts.get(provider);
    this.signOuts.delete(provider);
    if (said && this.app.untell(said.notice) && said.holds) this.app.tell(said.holds);
  }

  /** What was said about several sign-ins goes once somebody signed out and at most one is left. */
  readSignIns(): void {
    const now = this.spaces.signIns()?.length;
    if (!this.mcp || now === undefined) return;
    const { notice, signIns = now } = this.mcp, over = now < Math.min(2, signIns);
    if (over) this.app.untell(notice);
    this.mcp = over ? undefined : { notice, signIns };
  }

  /** Look whether the computer is signed in by now. The row says it. */
  private check(provider: string): Promise<void> {
    return this.app.operations.run(accountKey(provider), { label: "Checking your sign-in…", failure: "Cotal couldn't check your sign-in" }, async ({ signal }) => { await this.service.read({ signal }); await this.spaces.load(false, signal); });
  }

  /** Read what signing out stops, then ask. Nothing has changed yet. With `opened` Cotal was just given access to its files again, and this
   *  is what shows whether that was all of them. */
  askSignOut(provider: string, file?: LogoutFile, opened = false): Promise<void> {
    this.clear(provider);
    return this.app.operations.run(accountKey(provider), { label: "Checking what signing out stops…", failure: "Cotal couldn't check what signing out stops" }, async ({ signal }) => {
      try { this.ask(provider, reviewFor(await this.app.bridge.request(logoutReviewRequest({ provider, localFile: file }), { signal }), { provider, localFile: file }), file, opened ? accessRestored : undefined); }
      catch (error) {
        if (signal.aborted) throw error;
        this.refused(provider, error, file, true, opened ? accessMore : undefined);
      }
    });
  }

  /** Take an account off the list that nobody is signed in to any more. One that somebody signed in to meanwhile is signed out like any other. */
  remove(provider: string): Promise<void> {
    this.clear(provider);
    const host = hostOf(provider), target = { provider };
    return this.app.operations.run(accountKey(provider), { label: `Removing ${host}…`, failure: `Cotal couldn't remove ${host}`, way: "leave" }, async ({ signal }) => {
      const review = reviewFor(await this.app.bridge.request(logoutReviewRequest(target), { signal }), target);
      if (review.account.kind !== "absent" || review.spaces.length) return this.ask(provider, review);
      await this.app.bridge.request(logoutRequest(target, reviewedLogout(review)));
      await this.settle();
      if (accountsHere(this.service.get()).some(account => account.mode === "signed-out" && sameProvider(account.idpUrl, provider))) throw new DaemonRefusal("OPERATION_FAILED", "It's still on the list. Restart the background service, then try again.");
    });
  }

  private ask(provider: string, review: LogoutReview, file?: LogoutFile, lead?: string): void {
    this.put("questions", provider, { kind: "sign-out", review, text: logoutReviewCopy(review, file, this.spaces.label), ...(file ? { file } : {}), ...(lead ? { lead } : {}) });
  }

  /** The person answered the question on this account's row. */
  confirm(provider: string): Promise<void> {
    const question = this.get().questions[canonicalProvider(provider)];
    if (!question) return Promise.resolve();
    this.clear(provider);
    return question.kind === "access" ? this.openFiles(provider, question) : question.kind === "spaces" ? this.removeSpaces(provider, question.reviews) : this.signOut(provider, question);
  }

  /** Read which agents stop, then ask about every space that this account has here. The sign-in and the computer's record stay. */
  askSpaces(provider: string): Promise<void> {
    this.clear(provider);
    return this.app.operations.run(accountKey(provider), { label: REMOVAL_QUESTION.checking, failure: "Your spaces weren't turned off" }, async ({ signal }) => {
      await this.service.fresh(signal);
      const reviews: SpaceReview[] = [];
      for (const row of this.spaces.of(provider)) reviews.push({ row, review: await this.spaces.disconnectReview(row.space, signal) });
      if (reviews.length) this.askAbout(provider, reviews);
      else this.app.tell(ACCOUNT_SPACES_QUESTION.none(hostOf(provider)));
    });
  }

  private askAbout(provider: string, reviews: readonly SpaceReview[], lead = ACCOUNT_SPACES_QUESTION.title(hostOf(provider))): void {
    this.put("questions", provider, { kind: "spaces", lead, text: ACCOUNT_SPACES_QUESTION.text, items: reviews.map(({ row, review }) => `${row.label}: ${disconnectAgentsCopy(review)}`), reviews });
  }

  /** One after the other, each only while it is still this account's. It stops at the first that doesn't go, and says how far it came. */
  private removeSpaces(provider: string, reviews: readonly SpaceReview[]): Promise<void> {
    return this.app.operations.run(accountKey(provider), { label: `Turning off your spaces at ${hostOf(provider)}…`, failure: "Your spaces weren't turned off", way: "leave" }, async ({ update }) => {
      const names = (rows: readonly SpaceReview[]) => new Intl.ListFormat("en", { type: "conjunction" }).format(rows.map(({ row }) => row.label));
      for (const [at, { row, review }] of reviews.entries()) {
        update({ line: `Turning off ${row.label}…` });
        try { await this.spaces.disconnect(row, review, provider); }
        catch (error) {
          const done = reviews.slice(0, at), left = reviews.slice(at), code = codeOf(error);
          const said = done.length ? `${names(done)} ${done.length === 1 ? "is" : "are"} off on this computer. ` : "";
          // The list came with the refusal or is read again. Where neither can be read, the outcome below says how far it came.
          const now = code !== "REVIEW_REQUIRED" ? undefined : await (async () => error instanceof DaemonRefusal && error.review !== undefined ? readDisconnectReview(error.review, row.space) : this.spaces.disconnectReview(row.space))().catch(() => undefined);
          if (now) this.askAbout(provider, [{ row, review: now }, ...left.slice(1)], `${said}${REMOVAL_QUESTION.changed}`);
          else {
            const why = uncertain(error) ? `Cotal couldn't confirm that ${row.label} is off on this computer.` : code === "DISCONNECT_ACCOUNT_CHANGED" ? ACCOUNT_SPACES_QUESTION.moved : `${row.label} wasn't turned off. ${error instanceof Error ? error.message : String(error)}`;
            const rest = left.slice(1);
            this.put("outcomes", provider, { text: `${said}${why}${rest.length ? ` ${names(rest)} ${rest.length === 1 ? "is" : "are"} still on.` : ""}`, action: { kind: "spaces", label: "Check again" }, problem: true });
          }
          return this.settle();
        }
      }
      this.app.tell(`${names(reviews)} ${reviews.length === 1 ? "is" : "are"} off on this computer. You're still signed in to ${hostOf(provider)}.`);
      await this.settle();
    });
  }

  private signOut(provider: string, { review, file }: Extract<AccountQuestion, { kind: "sign-out" }>): Promise<void> {
    const target = { provider, localFile: file };
    const left = (result: Record<string, unknown>, how: { unfinished?: boolean; back?: boolean } = {}) => conversationLogoutNotice(result, hostOf(provider), this.spaces.label, { address: addressToType(provider), ...how });
    return this.app.operations.run(accountKey(provider), { label: `Signing out of ${hostOf(provider)}…`, failure: "Cotal couldn't finish signing out", way: "leave" }, async ({ update }) => {
      try {
        const result = await this.app.bridge.request(logoutRequest(target, reviewedLogout(review)), { onEvent: frame => { if (frame.event === "logout-cleanup") update({ line: "Ending saved conversations…" }); } });
        if (result.localLoginCleared === false) this.put("outcomes", provider, { text: "You're still signed in. Cotal kept the newer sign-in.", action: { kind: "none" }, problem: true });
        else if (result.localLoginCleared !== true && result.localLogin !== "absent") throw new DaemonRefusal("OPERATION_UNKNOWN", "Cotal couldn't confirm that you're signed out.");
        else {
          this.spaces.signedOut(provider);
          const notice = file ? localOnlyLogoutNotice(result) : left(result);
          if (notice) this.signOuts.set(canonicalProvider(provider), { notice: this.app.tell(notice), holds: left(result, { back: true }) });
        }
      } catch (error) {
        const again = error instanceof DaemonRefusal && error.code === "REVIEW_REQUIRED" && error.review !== undefined ? this.changed(provider, review, error, file) : false;
        const cleared = error instanceof DaemonRefusal && error.code === "OPERATION_PARTIAL" && error.changed?.some(item => item.kind === "local-login" && item.cleared === true && sameProvider(item.idp, provider));
        // The check that follows finds what is left and offers to finish it.
        if (cleared) { this.spaces.signedOut(provider); this.put("outcomes", provider, { text: left({ ...error.detail, serverRevoked: error.changed!.some(item => item.kind === "idp-session" && item.revoked === true) }, { unfinished: true }), action: { kind: "none" }, problem: true }); void this.fixes.watch(); }
        else if (!again) this.refused(provider, error, file, false);
      }
      await this.settle();
    });
  }

  /** Something changed since the question was asked, so it is asked again with what is true now. */
  private changed(provider: string, asked: LogoutReview, error: DaemonRefusal, file?: LogoutFile): boolean {
    let review: LogoutReview;
    try { review = reviewFor(error.review, { provider, localFile: file }); } catch { return false; }
    const account = changedLogoutAccount(reviewedLogout(asked), review);
    if (account) this.put("outcomes", provider, { text: account, action: { kind: "none" }, problem: true });
    else this.ask(provider, review, file, reviewRequired);
    return true;
  }

  private refused(provider: string, error: unknown, file: LogoutFile | undefined, reading: boolean, lead?: string): void {
    if (this.offerRepair(error, provider, "sign-out")) return;
    const outcome = logoutOutcome(error, this.spaces.label, reading, file !== undefined);
    const targets = accessTargets(error, this.app.facts.get().platform);
    if (targets && outcome.action.kind === "local-only") return this.askAccess(provider, targets, outcome.action.file, lead);
    this.put("outcomes", provider, { text: outcome.summary, ...(outcome.detail ? { detail: outcome.detail } : {}), action: outcome.action, problem: true });
  }

  private askAccess(provider: string, targets: readonly AccessTarget[], file?: LogoutFile, lead?: string): void {
    this.put("questions", provider, { kind: "access", text: ACCESS_QUESTION, items: targets.map(accessTargetCopy), targets, ...(file ? { file } : {}), ...(lead ? { lead } : {}) });
  }

  /** Give this account its own files back, and go on to signing out once that worked. Where other files need it by then, nothing was changed,
   *  and the person is asked about those. */
  private async openFiles(provider: string, { targets, file }: Extract<AccountQuestion, { kind: "access" }>): Promise<void> {
    const opened = await this.app.operations.run(accountKey(provider), { label: "Changing access to Cotal's files…", failure: "Cotal couldn't change access to its files", way: "leave" }, async () => {
      let text: string | undefined, left: LogoutFile | undefined;
      try {
        text = accessResultCopy(await this.app.bridge.request({ op: "logout-repair", idp: provider, targets }), targets);
        if (text === undefined) return true;
        left = file;
      } catch (error) {
        const now = codeOf(error) === "REVIEW_REQUIRED" ? accessTargets(error, this.app.facts.get().platform) : undefined;
        if (now) return this.askAccess(provider, now, file, accessChanged);
        // The running service is older and has no such change to make.
        if (codeOf(error) === "UNKNOWN_OP") return this.refused(provider, error, undefined, true);
        text = codeOf(error) === "REVIEW_REQUIRED" ? accessChanged : accessFailureCopy(error);
      }
      // Only what is known to have stayed closed is a reason to sign out without it.
      this.put("outcomes", provider, { text, problem: true, action: { kind: "check-access", label: "Check again", ...(left ? { localFile: left } : {}) } });
    });
    if (opened === true) await this.askSignOut(provider, undefined, true);
  }

  /** The way on from an outcome: the button beside it. */
  next(provider: string): void {
    const action = this.get().outcomes[canonicalProvider(provider)]?.action;
    if (!action) return;
    if (action.kind === "local-only") void this.askSignOut(provider, action.file);
    else if (action.kind === "spaces") void this.askSpaces(provider);
    else if (action.kind === "restart-service") this.app.ask("restart", () => this.clear(provider));
    else if (action.kind !== "none") void this.askSignOut(provider);
  }

  clear(provider: string): void {
    this.set({ questions: without(this.get().questions, provider), outcomes: without(this.get().outcomes, provider) });
  }

  private put<K extends "questions" | "outcomes">(slot: K, provider: string, value: AccountsState[K][string]): void {
    this.set({ [slot]: { ...this.get()[slot], [canonicalProvider(provider)]: value } } as unknown as Pick<AccountsState, K>);
  }

  private async settle(): Promise<void> {
    await this.service.read();
    await this.spaces.load(false);
  }
}
