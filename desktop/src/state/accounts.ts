import { codeOf } from "../lib/bridge";
import { Store } from "../lib/store";
import { accessChanged, accessFailureCopy, accessResultCopy, accessRestored, accessTargets, ACCESS_QUESTION, accessTargetCopy, changedLogoutAccount, logoutOutcome, logoutRequest, logoutReviewCopy, logoutReviewRequest, reviewedLogout, reviewFor, reviewRequired, type LogoutReview } from "../logout-review";
import { canonicalProvider, conversationLogoutNotice, DaemonRefusal, isCotalCloudIdp, keptCredentialsNotice, localOnlyLogoutNotice, sameProvider, type AccessTarget, type LogoutFile, type LogoutRecoveryAction } from "../model";
import type { Approvals } from "./approvals";
import type { Context } from "./context";
import type { Fixes } from "./fixes";
import type { Service } from "./service";
import type { Spaces } from "./spaces";

/** What the person is asked before an account on this computer changes. */
export type AccountQuestion =
  | { readonly kind: "sign-out"; readonly text: string; readonly lead?: string; readonly review: LogoutReview; readonly file?: LogoutFile }
  | { readonly kind: "access"; readonly text: string; readonly items: readonly string[]; readonly targets: readonly AccessTarget[]; readonly file?: LogoutFile };

/** How signing out ended, where the row itself does not say it. */
export interface AccountOutcome { readonly text: string; readonly detail?: string; readonly action: LogoutRecoveryAction; readonly problem: boolean }

/** Both by the account's address in its one form, however the service writes it. */
export interface AccountsState {
  readonly questions: Readonly<Record<string, AccountQuestion>>;
  readonly outcomes: Readonly<Record<string, AccountOutcome>>;
}

export const accountKey = (provider: string): string => `account:${canonicalProvider(provider)}`;
export const hostOf = (provider: string): string => isCotalCloudIdp(provider) ? "Cotal Cloud" : new URL(provider).host;

const without = <T>(all: Readonly<Record<string, T>>, provider: string): Readonly<Record<string, T>> => { const { [canonicalProvider(provider)]: _, ...rest } = all; return rest; };

/** Signing in and out. Each account has its own row, and none waits for another. */
export class Accounts extends Store<AccountsState> {
  constructor(private readonly app: Context, private readonly service: Service, private readonly spaces: Spaces, private readonly approvals: Approvals, private readonly fixes: Fixes) {
    super({ questions: {}, outcomes: {} });
  }

  signIn(address: string): Promise<boolean | undefined> {
    const provider = canonicalProvider(address);
    this.clear(provider);
    return this.app.operations.run(accountKey(provider), { label: `Signing in to ${hostOf(provider)}…`, failure: "Sign-in didn't finish" }, async ({ signal, update }) => {
      try {
        update({ line: "Starting the background service…" });
        await this.service.up(signal);
        update({ line: "Opening your browser…" });
        const result = await this.app.bridge.request({ op: "login", idp: provider }, { signal, onEvent: frame => {
          if (frame.event !== "login-prompt" || !frame.prompt) return;
          this.approvals.ask(provider, frame.prompt);
          update({ line: "Waiting for your approval in the browser." });
        } });
        if (result.outcome !== "signed-in") {
          const reason = String(result.reason ?? "refused");
          throw new DaemonRefusal(reason === "unreachable" ? "SIGN_IN_UNREACHABLE" : reason.toUpperCase().replaceAll("-", "_"), String(result.message ?? "Sign-in was not completed."));
        }
        this.approvals.end(provider);
        update({ line: "Reading your spaces…", way: "leave" });
        await this.spaces.load(true);
        await this.service.read();
        const kept = keptCredentialsNotice(result);
        if (kept) this.app.tell(kept);
        return true;
      } finally { this.approvals.end(provider); }
    });
  }

  /** Read what signing out stops, then ask. Nothing has changed yet. */
  askSignOut(provider: string, file?: LogoutFile): Promise<void> {
    this.clear(provider);
    return this.app.operations.run(accountKey(provider), { label: "Checking what signing out stops…", failure: "Cotal couldn't check what signing out stops" }, async ({ signal }) => {
      try { this.ask(provider, reviewFor(await this.app.bridge.request(logoutReviewRequest({ provider, localFile: file }), { signal }), { provider, localFile: file }), file); }
      catch (error) {
        if (signal.aborted) throw error;
        this.refused(provider, error, file, true);
      }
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
    return question.kind === "access" ? this.openFiles(provider, question) : this.signOut(provider, question);
  }

  private signOut(provider: string, { review, file }: Extract<AccountQuestion, { kind: "sign-out" }>): Promise<void> {
    const target = { provider, localFile: file };
    return this.app.operations.run(accountKey(provider), { label: `Signing out of ${hostOf(provider)}…`, failure: "Cotal couldn't finish signing out", way: "leave" }, async ({ update }) => {
      try {
        const result = await this.app.bridge.request(logoutRequest(target, reviewedLogout(review)), { onEvent: frame => { if (frame.event === "logout-cleanup") update({ line: "Ending saved conversations…" }); } });
        if (result.localLoginCleared === false) this.put("outcomes", provider, { text: "You're still signed in. Cotal kept the newer sign-in.", action: { kind: "none" }, problem: true });
        else if (result.localLoginCleared !== true && result.localLogin !== "absent") throw new DaemonRefusal("OPERATION_UNKNOWN", "Cotal couldn't confirm that you're signed out.");
        else {
          const notice = file ? localOnlyLogoutNotice(result) : conversationLogoutNotice(result, hostOf(provider));
          if (notice) this.app.tell(notice);
        }
      } catch (error) {
        const again = error instanceof DaemonRefusal && error.code === "REVIEW_REQUIRED" && error.review !== undefined ? this.changed(provider, review, error, file) : false;
        const cleared = error instanceof DaemonRefusal && error.code === "OPERATION_PARTIAL" && error.changed?.some(item => item.kind === "local-login" && item.cleared === true && sameProvider(item.idp, provider));
        // The check that follows finds what is left and offers to finish it.
        if (cleared) void this.fixes.look();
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

  private refused(provider: string, error: unknown, file: LogoutFile | undefined, reading: boolean): void {
    const outcome = logoutOutcome(error, this.spaces.label, reading, file !== undefined);
    const targets = accessTargets(error, this.app.facts.get().platform);
    if (targets && outcome.action.kind === "local-only") {
      this.put("questions", provider, { kind: "access", text: ACCESS_QUESTION, items: targets.map(accessTargetCopy), targets, file: outcome.action.file });
      return;
    }
    this.put("outcomes", provider, { text: outcome.summary, ...(outcome.detail ? { detail: outcome.detail } : {}), action: outcome.action, problem: true });
  }

  /** Give this account its own files back, so signing out can go on. */
  private openFiles(provider: string, { targets, file }: Extract<AccountQuestion, { kind: "access" }>): Promise<void> {
    return this.app.operations.run(accountKey(provider), { label: "Changing access to Cotal's files…", failure: "Cotal couldn't change access to its files", way: "leave" }, async () => {
      let text: string | undefined, problem = true;
      try { text = accessResultCopy(await this.app.bridge.request({ op: "logout-repair", idp: provider, targets }), targets); if (!text) { text = accessRestored; problem = false; } }
      catch (error) { text = codeOf(error) === "REVIEW_REQUIRED" ? accessChanged : accessFailureCopy(error); }
      this.put("outcomes", provider, { text, problem, action: problem ? { kind: "check-access", label: "Check again", ...(file ? { localFile: file } : {}) } : { kind: "sign-out", label: "Sign out" } });
    });
  }

  /** The way on from an outcome: the button beside it. */
  next(provider: string): void {
    const action = this.get().outcomes[canonicalProvider(provider)]?.action;
    if (!action) return;
    if (action.kind === "local-only") void this.askSignOut(provider, action.file);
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
