import { setTimeout as pause } from "node:timers/promises";
import {
  EpEnvelopeError, MAX_LIVE_RIGHTS_WAIT_MS, principalKey, resolveLiveRightsRequest,
  type EpServeContext, type LiveRightsAdmission, type LiveRightsTarget, type LiveRightsWireAsk,
  type LiveRightsWireAuthority, type LiveRightsWireQuery, type LiveRightsWireView,
} from "@cotal-ai/core";

const POLL_MS = 100;
const MAX_WAITS = 1024;

export class LiveRightsRequests {
  private readonly questions = new Map<string, AbortController>();

  constructor(private readonly admission: LiveRightsAdmission, private readonly authority: LiveRightsWireAuthority) {}

  async list(ctx: EpServeContext, query: LiveRightsWireQuery, guard: () => void): Promise<{ rights: LiveRightsWireView | "unavailable" }> {
    if (!ctx.request.replyExpected) throw new EpEnvelopeError("bad-request", "the rights query requires a reply", undefined, "not-executed");
    const target = await resolveLiveRightsRequest(this.admission, this.authority, ctx);
    const key = `${principalKey(target.owner, target.actor).key}.${target.lifecycleUid}`;
    const previous = this.questions.get(key);
    previous?.abort();
    if (previous === undefined && this.questions.size >= MAX_WAITS) return { rights: "unavailable" };
    const question = new AbortController();
    this.questions.set(key, question);
    try { return await this.wait(ctx, target, query, question.signal, guard); }
    finally { if (this.questions.get(key) === question) this.questions.delete(key); }
  }

  private async wait(ctx: EpServeContext, target: LiveRightsTarget, query: LiveRightsWireQuery, signal: AbortSignal,
    guard: () => void): Promise<{ rights: LiveRightsWireView | "unavailable" }> {
    const remaining = (ctx.receivedAtMonotonicMs ?? performance.now()) + (ctx.request.deadlineMs ?? 30_000) - performance.now();
    const duration = Math.min(query.waitMs ?? 0, MAX_LIVE_RIGHTS_WAIT_MS, Math.max(0, remaining - 2_000));
    const deadline = performance.now() + duration;
    try {
      while (!signal.aborted) {
        guard();
        const view = await this.authority.current(target);
        if (signal.aborted) break;
        if (query.afterRevision === undefined || view.revision > query.afterRevision || performance.now() >= deadline) {
          await resolveLiveRightsRequest(this.admission, this.authority, ctx);
          const current = await this.authority.current(target);
          if (signal.aborted) break;
          guard();
          return { rights: projectView(current) };
        }
        await pause(Math.max(0, Math.min(POLL_MS, deadline - performance.now())), undefined, { signal });
      }
    } catch { /* An ended or unreadable observation releases no authority. */ }
    return { rights: "unavailable" };
  }

  async ask(ctx: EpServeContext, input: LiveRightsWireAsk, guard: () => void) {
    if (!ctx.request.replyExpected || input.reason.trim().length === 0)
      throw new EpEnvelopeError("bad-request", "a right request requires a reply and a reason", undefined, "not-executed");
    if (!this.authority.ask) throw new EpEnvelopeError("unimplemented", "right requests are not enabled", undefined, "not-executed");
    const target = await resolveLiveRightsRequest(this.admission, this.authority, ctx);
    guard();
    const { id, revision, state, expiresAt } = await this.authority.ask(target, input.rights, input.reason);
    return { id, revision, state, expiresAt };
  }

  close(): void {
    for (const question of this.questions.values()) question.abort();
    this.questions.clear();
  }
}

function projectView(view: LiveRightsWireView): LiveRightsWireView {
  return {
    revision: view.revision, scope: view.scope, allowSubscribe: view.allowSubscribe, allowPublish: view.allowPublish,
    ownAsks: view.ownAsks.map(({ id, state, revision, expiresAt }) => ({ id, state, revision, expiresAt })),
  };
}
