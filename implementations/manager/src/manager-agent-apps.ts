/** `agent-app-manage` and `agent-app-account`: the owner of this computer installs, updates or removes an agent app on it, or signs it in or
 *  out. The Manager checks who asks. The computer's background service does the work and owns the record of it. */
import { EpEnvelopeError, type EpServeContext } from "@cotal-ai/core";
import { isCommandFailure } from "@cotal-ai/workspace";
import type { ManagerConfig } from "./manager-config.js";
import { ownerRequests, type OwnerRequests } from "./owner-request.js";

/** The one caller whose operation this is, as the broker authenticated it. */
export interface AgentAppCaller {
  readonly space: string; readonly instance: string; readonly owner: string; readonly actor: string; readonly lifecycle: string;
}
/** `manage` changes the app itself, `account` its sign-in. Neither ever reads or answers an operation of the other. */
export type AgentAppRequestKind = "manage" | "account";
/** Hand the request to the computer's service. `mayStill` is asked right before anything changes. A rejection with a refused
 *  {@link isCommandFailure} never reached the service. */
export type ManageAgentApp = (kind: AgentAppRequestKind, caller: AgentAppCaller, request: unknown, mayStill: () => Promise<boolean>) => Promise<unknown>;

const unavailable = "This Manager does not serve agent app changes for an owned computer.";
/** While a person approves a sign-in or seals their key for it, their right is asked for again this often. */
const WATCH_MS = 15_000;
/** A sign-in waits ten minutes for its person at the most, so nothing is watched for longer. */
const WATCHED_MS = 11 * 60_000;

export class ManagerAgentApps {
  private readonly requests: Record<AgentAppRequestKind, OwnerRequests>;
  /** Open sign-ins, each with the newest request about it that its caller was allowed to make. */
  private readonly open = new Map<string, EpServeContext>();

  constructor(private readonly config: Readonly<ManagerConfig>, localExecution: () => boolean) {
    const of = (scope: string) => ownerRequests(config, localExecution, { denied: `Only this computer's owner with the ${scope} scope can make this request.`, unavailable });
    this.requests = { manage: of("agent-apps-manage"), account: of("agent-apps-account") };
  }

  async serve(kind: AgentAppRequestKind, ctx: EpServeContext): Promise<unknown> {
    const requests = this.requests[kind], { op, operationId } = ctx.request.args as { op: string; operationId: string };
    if (!this.config.manageAgentApp) throw new EpEnvelopeError("unimplemented", unavailable, undefined, "not-executed");
    await requests.authorize(ctx);
    // A read starts nothing. For the others an answer that is lost says nothing about the change.
    const outcome = op === "read" ? "not-executed" : "unknown";
    const mayStill = () => requests.authorize(ctx).then(() => true, (error: unknown) => {
      if (error instanceof EpEnvelopeError && error.code === "permission-denied") return false;
      throw error;
    });
    let view: unknown;
    try { view = await this.ask(kind, ctx, ctx.request.args, mayStill); }
    catch (error) {
      console.error("The computer's background service did not answer for an agent app:", error);
      const sent = !(isCommandFailure(error) && error.outcome === "refused");
      throw new EpEnvelopeError("unavailable", "This computer's background service did not answer. Read the operation again before you start another one.", undefined, sent ? outcome : "not-executed");
    }
    if (kind === "account" && waitsForPerson(view)) this.watch(ctx, operationId);
    requests.beforeReply(ctx, outcome);
    return view;
  }

  private ask(kind: AgentAppRequestKind, { subject: { caller, instanceId } }: EpServeContext, request: unknown, mayStill: () => Promise<boolean>): Promise<unknown> {
    return this.config.manageAgentApp!(kind, { space: this.config.space, instance: instanceId!, owner: caller.owner, actor: caller.actor, lifecycle: caller.uid }, request, mayStill);
  }

  /** Ask for the caller's right while they approve a sign-in at the provider or seal their key, and end the sign-in once the right is gone.
   *  Where the sign-in service can't tell, nothing is sent, and the computer's service ends a sign-in that nobody has vouched for in a while. */
  private watch(ctx: EpServeContext, operationId: string): void {
    const { owner, actor, uid } = ctx.subject.caller, key = JSON.stringify([owner, actor, uid, operationId]);
    const watched = this.open.has(key);
    this.open.set(key, ctx);
    if (watched) return;
    const until = Date.now() + WATCHED_MS;
    const look = async (): Promise<void> => {
      const newest = this.open.get(key)!;
      const held = await this.requests.account.stillHeld(newest);
      if (held !== undefined) {
        const view = await this.ask("account", newest, { op: held ? "read" : "cancel", operationId }, async () => false).catch(() => undefined);
        // A cancel that did not reach the service is sent again at the next look.
        if (view !== undefined && !waitsForPerson(view)) { this.open.delete(key); return; }
      }
      if (Date.now() >= until) { this.open.delete(key); return; }
      again();
    };
    const again = () => { setTimeout(() => { void look(); }, WATCH_MS).unref(); };
    again();
  }
}

const waitsForPerson = (view: unknown): boolean => ["approval-required", "key-required"].includes((view as { reason?: string } | undefined)?.reason ?? "");
