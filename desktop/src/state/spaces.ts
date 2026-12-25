import { codeOf, unknownToService } from "../lib/bridge";
import { pause } from "../lib/pause";
import { Store } from "../lib/store";
import { accountSpace, approvalFailure, catalogRefreshNotice, COTAL_CLOUD_IDP, DaemonRefusal, type AccountSpace } from "../model";
import { disconnectAgentsCopy, readDisconnectReview, reviewedDisconnect, type DisconnectReview } from "../removal";
import { spaceRows, type SpaceRow } from "../space-rows";
import { REMOVAL_QUESTION } from "../surface-copy";
import type { Approvals } from "./approvals";
import type { Context } from "./context";
import type { Fixes } from "./fixes";
import type { Service } from "./service";

export interface RemovalAsk { readonly review: DisconnectReview; readonly text: string; readonly lead?: string }

export interface SpacesState {
  /** Every space of the accounts on this computer, from the lists saved here. */
  readonly catalog: readonly AccountSpace[];
  readonly loaded: boolean;
  /** The saved lists could not be read, so nobody knows yet whether there are any. */
  readonly unread?: boolean;
  /** What the last refresh could not do. */
  readonly notice: string;
  readonly questions: Readonly<Record<string, RemovalAsk>>;
}

const START_SEEN_MS = 5_000;
export const spaceKey = (space: string): string => `space:${space}`;

/** The person's spaces. Each row is changed by itself, so adding one never waits for another. */
export class Spaces extends Store<SpacesState> {
  constructor(private readonly app: Context, private readonly service: Service, private readonly approvals: Approvals, private readonly fixes: Fixes) {
    super({ catalog: [], loaded: false, notice: "", questions: {} });
  }

  readonly label = (space: string): string => accountSpace(this.get().catalog.find(item => item.space === space), space).label;

  /** Read the saved lists, or with `refresh` ask the accounts for them first. A failure is said on the page and changes nothing. */
  async load(refresh: boolean, signal?: AbortSignal): Promise<void> {
    try {
      const result = await this.app.bridge.request({ op: "spaces", refresh }, { signal });
      const rows = Array.isArray(result.spaces) ? result.spaces as { space: string; mode?: string; label?: string; idp?: string; catalogId?: string; kind?: string; role?: string }[] : [];
      this.set({
        loaded: true,
        unread: false,
        catalog: rows.filter(row => row.mode === "user").map(({ space, label, idp, catalogId, kind, role }) => ({ space, label: label ?? "", ...(idp ? { provider: idp } : {}), ...(catalogId ? { catalogId } : {}), ...(kind ? { kind } : {}), ...(role ? { role } : {}) })),
      });
      if (refresh) this.set({ notice: catalogRefreshNotice(result) });
    } catch (error) {
      const unseen = codeOf(error) === "OPERATION_UNKNOWN";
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

  /** Let a space run agents on this computer. Cancel leaves it as it was. */
  add(row: SpaceRow): Promise<void> {
    const provider = row.provider ?? COTAL_CLOUD_IDP;
    return this.app.operations.run(spaceKey(row.space), { label: `Adding ${row.label}…`, failure: `${row.label} wasn't added` }, async ({ signal, update }) => {
      try {
        await this.service.up(signal);
        await this.app.bridge.request({ op: "setup", space: row.space, idp: provider }, { signal, onEvent: frame => {
          if (frame.event === "login-prompt" && frame.prompt) { this.approvals.ask(provider, frame.prompt); update({ line: "Waiting for your approval in the browser." }); }
          if (frame.event === "setup-progress" && frame.progress) update({ line: STEPS[frame.progress.step] });
        } });
      } catch (error) {
        if (signal.aborted) await this.undo(row);
        else if (codeOf(error) === "APPROVAL_PENDING") return;
        throw error;
      } finally {
        this.approvals.end(provider);
        await this.service.read();
      }
    });
  }

  /** A cancelled add may already have switched the space on. */
  private async undo(row: SpaceRow): Promise<void> {
    if (row.group !== "other" || !await this.service.read() || this.now(row.space)?.group !== "using") return;
    await this.app.bridge.request({ op: "space-intent", space: row.space, enabled: false }).catch(() => undefined);
  }

  private now(space: string): SpaceRow | undefined {
    const { status } = this.service.get();
    return status && spaceRows(status, this.get().catalog).find(row => row.space === space);
  }

  /** Read which agents a removal stops, then ask. */
  askRemove({ space, label }: Pick<SpaceRow, "space" | "label">): Promise<void> {
    return this.app.operations.run(spaceKey(space), { label: REMOVAL_QUESTION.checking, failure: `${label} wasn't removed` }, async ({ signal }) => {
      try { this.ask(space, readDisconnectReview(await this.app.bridge.request({ op: "service-disconnect-review", space }, { signal }), space)); }
      catch (error) { throw unknownToService(error) ? new DaemonRefusal("VERSION_MISMATCH", REMOVAL_QUESTION.older) : error; }
    });
  }

  private ask(space: string, review: DisconnectReview, lead?: string): void {
    this.question(space, { review, text: disconnectAgentsCopy(review), ...(lead ? { lead } : {}) });
  }

  remove({ space, label }: Pick<SpaceRow, "space" | "label">): Promise<void> {
    const asked = this.get().questions[space];
    if (!asked) return Promise.resolve();
    this.question(space, undefined);
    return this.app.operations.run(spaceKey(space), { label: `Removing ${label}…`, failure: `${label} wasn't removed`, way: "leave" }, async () => {
      try {
        const result = await this.app.bridge.request({ op: "service-disconnect", space, reviewed: reviewedDisconnect(asked.review) });
        if (["unavailable", "refused", "local-state-error"].includes(String(result.state))) throw new DaemonRefusal("OPERATION_UNKNOWN", typeof result.message === "string" ? result.message : "Cotal couldn't confirm that this space was removed from this computer.");
      } catch (error) {
        if (!(error instanceof DaemonRefusal) || error.code !== "REVIEW_REQUIRED") throw error;
        const review = error.review === undefined ? await this.app.bridge.request({ op: "service-disconnect-review", space }) : error.review;
        this.ask(space, readDisconnectReview(review, space), REMOVAL_QUESTION.changed);
      } finally { await this.service.read(); }
    });
  }

  keep(space: string): void { this.question(space, undefined); }

  /** Ask the space's owner again to allow this computer. */
  askAgain({ space }: SpaceRow): Promise<void> {
    return this.app.operations.run(spaceKey(space), { label: "Asking the space owner again…", failure: "The request wasn't sent", way: "leave" }, async () => {
      const result = await this.app.bridge.request({ op: "register-again", space });
      if (!["approval-required", "pending", "registered"].includes(String(result.outcome))) throw new DaemonRefusal("OPERATION_FAILED", approvalFailure(String(result.reason ?? result.outcome)).text);
      await this.service.read();
    });
  }

  /** Move a space that another sign-in on this computer holds to this account. */
  recover({ space, custody }: SpaceRow): Promise<void> {
    if (!custody) return Promise.resolve();
    return this.app.operations.run(spaceKey(space), { label: "Moving this space to this account…", failure: "This space wasn't moved", way: "leave" }, async () => {
      await this.app.bridge.request({ op: "space-recover", space, ...custody });
      await this.service.read();
    });
  }

  /** Start a space's agent host again. Once it starts, the space's own status says how it goes. */
  start({ space, label }: SpaceRow): Promise<void> {
    return this.app.operations.run(spaceKey(space), { label: `Starting ${label}…`, failure: `${label} didn't start`, way: "leave" }, async () => {
      const started = this.app.bridge.request({ op: "manager-start", space });
      started.catch(() => undefined);
      const seen = async () => {
        for (const end = Date.now() + START_SEEN_MS; Date.now() < end;) {
          await pause(500);
          if (await this.service.read() && this.now(space)?.word === "Reconnecting") return;
        }
        await started;
      };
      await Promise.race([started, seen()]);
      await this.service.read();
    });
  }

  /** The button on a row, whatever it is for. */
  fix(row: SpaceRow): Promise<void> {
    switch (row.fix?.action) {
      case "ask-again": return this.askAgain(row);
      case "recover": return this.recover(row);
      case "start": return this.start(row);
      case "check": return this.app.operations.run(spaceKey(row.space), { label: "Checking…", failure: "Cotal couldn't check this space" }, async ({ signal }) => { await this.service.read({ signal }); });
      case "remove": return this.askRemove(row);
      case "restart-service": return Promise.resolve(this.app.ask("restart"));
      case "fix": return this.fixes.settle(row.space, row.fix.label, DOING[row.fix.label] ?? "Finishing…");
      default: return Promise.resolve();
    }
  }

  private question(space: string, ask: RemovalAsk | undefined): void {
    const { [space]: _, ...rest } = this.get().questions;
    this.set({ questions: ask ? { ...rest, [space]: ask } : rest });
  }
}

const STEPS: Record<string, string> = {
  install: "Getting the background service ready…", "sign-in": "Checking your sign-in…", discover: "Found your space.",
  manager: "Starting the agent host…", applications: "Looking for your agent apps…", register: "Registering this computer…", connect: "Connecting…",
};
const DOING: Record<string, string> = {
  "Register again": "Registering this computer again…", "Finish removing": "Removing this space…", "Remove old registration": "Removing the old registration…", "Try again": "Trying again…",
};
